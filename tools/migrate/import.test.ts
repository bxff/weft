import { expect, test } from 'bun:test'
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RmDocument } from '../../packages/rm-format/src/index'
import { applyOps } from '../../packages/sync-engine/src/apply-ops'
import { recoveryPage } from '../../packages/sync-engine/src/snapshot'
import { importApiKey, init, Library, MemoryStorage } from '../../device/revisions/client'
import { new_catalogue } from '../../device/target/revisions/weft_revisions.js'
import { startCloud } from '../../apps/cloud/src/server'
import { testDatabase } from '../../apps/cloud/test/postgres'
import { history, json, record } from './history'
import { prepare } from './library'
import { catalogue, tabletOriginals } from './catalogue'

async function relayFixture() {
    const database = await testDatabase()
    try {
        const server = await startCloud({ db: database.url, port: 0, testLocal: true })
        return { ...server, async stop() {
            try { await server.stop() } finally { await database.close() }
        } }
    } catch (error) {
        await database.close()
        throw error
    }
}

async function reader() {
    if (!process.env.WEFT_LEGACY_ROOT) throw Error('Set WEFT_LEGACY_ROOT to the pinned release checkout')
    const root = resolve(process.env.WEFT_LEGACY_ROOT)
    const { CloudStore } = await import(join(root, 'apps/cloud/src/store.ts'))
    const { encodeSnapshot } = await import(join(root, 'packages/sync-engine/src/snapshot.ts'))
    return { root, CloudStore, encodeSnapshot }
}

test('a detached original keeps only surviving bindings at the imported tip', async () => {
    const authorUuid = crypto.randomUUID(), page = crypto.randomUUID()
    const doc = RmDocument.empty(authorUuid)
    const source = RmDocument.parse(await Bun.file('fixtures/ferrari-bridge-real-page.rm').bytes())
    const stroke = source.blocks.find(b => b.type === 'sceneLineItem' && b.line)
    if (stroke?.type !== 'sceneLineItem' || !stroke.line) throw Error('Missing stroke fixture')
    // These are independent strokes. The source fixture's move ID would
    // make both refer to another placement of the same native mark.
    const line = { ...stroke.line, moveId: null }
    const refs = [0, 1].map(() => ({ authorUuid, clock: doc.appendLine(line, { authorUuid }).itemId.part2 }))
    const shape = {
        shapeId: 'shape:arrow', kind: 'arrow', props: {}, state: 'detached', x: 0, y: 0, rotation: 0,
        renderRevision: 'rev', version: { ts: 1, actor: authorUuid },
        rendered: [{ partKey: 'head', contentHash: 'old', items: refs }],
    }
    const db = {
        truncationFloor: () => 0, assetCatalogue: () => ({ files: [], digests: {} }), historyPoints: () => [],
        readRecoveryPage: () => null, getOverlay: () => JSON.stringify({ shapes: [shape] }),
        getSnapshotBytes: () => null, opsInRange: () => [], getAsset: () => null, stateWithErasesAt: () => { throw Error() },
    }
    const rows = () => [...history(db, ['owner', crypto.randomUUID(), page], doc.serialize())].map(row =>
        JSON.parse(Buffer.from(Object.fromEntries(JSON.parse(row))[page + '/overlay'], 'base64').toString()))
    expect(rows()).toEqual([{ shapes: [shape] }])
    shape.kind = 'draw'
    expect(rows()).toEqual([{ shapes: [{ ...shape, kind: 'draw-native' }] }])
    shape.kind = 'arrow'
    doc.tombstone({ part1: doc.resolveAuthor(authorUuid), part2: refs[1]!.clock })
    expect(rows()).toEqual([{ shapes: [{ ...shape,
        rendered: [{ partKey: 'head', contentHash: '', items: [refs[0]] }],
    }] }])
})

test('prepare rejects an empty active inventory and can retry a missing page without replacing prior output', async () => {
    const { root, CloudStore } = await reader()
    const dir = mkdtempSync(join(tmpdir(), 'weft-retry-'))
    const snapshot = join(dir, 'snapshot'), cache = join(dir, 'sealed'), key = join(dir, 'key')
    const doc = crypto.randomUUID(), page = crypto.randomUUID()
    const run = (input = snapshot) => Bun.spawnSync([process.execPath, '--no-env-file', '--no-install',
        'tools/migrate/index.ts', '--prepare'], { env: {
        WEFT_LEGACY_ROOT: root, WEFT_SNAPSHOT: input, WEFT_ACCOUNT: 'owner', WEFT_TABLET: dir,
        WEFT_RELAY: 'https://relay.invalid', WEFT_CACHE: cache, WEFT_KEY_FILE: key,
    } })
    try {
        const db = new CloudStore(join(dir, 'source'))
        try {
            db.putDocuments('owner', JSON.stringify({ documents: [{ id: doc, type: 'folder', name: 'Gone', deleted: true }] }))
            db.db.run('VACUUM INTO ?', [snapshot + '.trash'])
            db.putDocuments('owner', JSON.stringify({ documents: [{ id: doc, type: 'notebook', name: 'Book', pages: [{ id: page }] }] }))
            db.db.run('VACUUM INTO ?', [snapshot])
        } finally { db.close() }
        const trash = run(snapshot + '.trash')
        expect(trash.exitCode).toBe(1)
        expect(trash.stderr.toString()).toContain('Trash')
        expect(run().exitCode).toBe(1)
        for (const path of [key, key + '.originals', cache]) expect(existsSync(path)).toBe(false)
        mkdirSync(join(dir, doc))
        writeFileSync(join(dir, doc, page + '.rm'), RmDocument.empty(page).serialize())
        writeFileSync(key + '.originals', 'existing')
        expect(run().exitCode).toBe(1)
        expect(readFileSync(key + '.originals', 'utf8')).toBe('existing')
        rmSync(key + '.originals')
        const retry = run()
        expect(retry.exitCode, retry.stderr.toString()).toBe(0)
    } finally { rmSync(dir, { recursive: true, force: true }) }
}, 20000)

test('a checkpoint gap decodes each edit once and matches strict replay', async () => {
    const { CloudStore, encodeSnapshot } = await reader()
    const db = new CloudStore()
    const address: [string, string, string] = ['owner', crypto.randomUUID(), crypto.randomUUID()]
    try {
        const operations = Array.from({ length: 800 }, (_, ts) => json({
            op: 'delete-object', id: 'shape:a', version: { actor: 'writer', ts },
        }))
        const id = { author: crypto.randomUUID(), clock: 123 }
        const end = { author: null, clock: 0 }
        operations.splice(1, 0, json({ op: 'tombstone', id }), json({
            op: 'add', id, parent: { author: null, clock: 11 }, left: end, right: end,
            payload: { kind: 'line', tool: 2, color: 0, thicknessScale: 1, startingLength: 0, points: [] },
        }))
        db.putSnapshot(...address, encodeSnapshot(RmDocument.empty(address[2]).serialize(), { shapes: [] }))
        db.appendOps(...address, operations, 'browser')
        const expected = db.stateWithErasesAt(...address, operations.length, true)
        const intermediate = db.stateWithErasesAt(...address, 3, true)
        const original = db.opsInRange.bind(db)
        let decoded = 0
        db.opsInRange = (...args: unknown[]) => {
            const rows = original(...args)
            decoded += rows.length
            return rows
        }
        const rows = [...history(db, address)].map(row => Object.fromEntries(JSON.parse(row)))
        expect(rows).toHaveLength(operations.length + 1)
        expect(rows[3]![address[2] + '/ink']).toBe(Buffer.from(intermediate.rm).toString('base64'))
        expect(rows.at(-1)![address[2] + '/ink']).toBe(Buffer.from(expected.rm).toString('base64'))
        expect(rows.at(-1)![address[2] + '/overlay']).toBe(json(expected.overlay).toString('base64'))
        expect(decoded).toBeLessThanOrEqual(operations.length * 2)
        // v1 displays by timestamp, which can move backwards across a restart.
        db.db.run('UPDATE page_ops SET ts=0 WHERE seq=3')
        const first = Object.fromEntries(JSON.parse(history(db, address).next().value!))
        expect(JSON.parse(Buffer.from(first['origin/point'], 'base64').toString()).point.seq).toBe(3)
        expect(first[address[2] + '/ink']).toBe(Buffer.from(intermediate.rm).toString('base64'))
    } finally { db.close() }
})

test('the offline copy includes retired pages from just one owner', async () => {
    const { root, CloudStore, encodeSnapshot } = await reader()
    const dir = mkdtempSync(join(tmpdir(), 'weft-import-'))
    const live = join(dir, 'source'), snapshot = join(dir, 'frozen')
    const cache = join(dir, 'sealed'), key = join(dir, 'key'), output = join(dir, 'originals')
    const doc = crypto.randomUUID(), page = crypto.randomUUID(), retired = crypto.randomUUID()
    const cloud = await relayFixture()
    const relay = 'http://127.0.0.1:' + cloud.port
    const run = (mode: string, input = snapshot) => Bun.spawn([process.execPath, '--no-env-file', '--no-install',
        'tools/migrate/index.ts', mode], { env: {
        WEFT_LEGACY_ROOT: root, WEFT_SNAPSHOT: input, WEFT_ACCOUNT: 'owner', WEFT_OUTPUT: output, WEFT_TABLET: dir,
        WEFT_RELAY: relay, WEFT_CACHE: cache, WEFT_KEY_FILE: key,
    }, stdout: 'ignore', stderr: 'pipe' }).exited
    try {
        const source = new CloudStore(live)
        const ink = await Bun.file('fixtures/ferrari-bridge-real-page.rm').bytes()
        const checkpoint = encodeSnapshot(ink, { shapes: [] })
        const different = RmDocument.empty(crypto.randomUUID()).serialize()
        mkdirSync(join(dir, doc))
        writeFileSync(join(dir, doc, page + '.rm'), different)
        const local = crypto.randomUUID(), unknown = crypto.randomUUID(), photo = local + '.png'
        const image = await Bun.file('fixtures/test-photo.png').bytes()
        writeFileSync(join(dir, doc + '.content'), json({ fileType: 'notebook', formatVersion: 2, cPages: {
            pages: [{ id: page, idx: { value: 'ba' } }, ...[retired, local].map(id => ({ id, deleted: { value: 1 } }))],
        } }))
        for (const p of [retired, local, unknown]) {
            mkdirSync(join(dir, doc, p))
            writeFileSync(join(dir, doc, p + '.rm'), ink)
            writeFileSync(join(dir, doc, p, photo), image)
        }
        const wire = Buffer.from(JSON.stringify({ op: 'earlier', data: 'a'.repeat(512) }))
        try {
            source.putDocuments('owner', JSON.stringify({ documents: [
                { id: doc, name: 'V1', type: 'notebook', pages: [{ id: page }] },
            ] }))
            source.putPage('owner', doc, page, '', ink, 'tablet')
            source.putTemplate('owner', 'Grid', 'image/svg+xml', Buffer.from('<svg/>'))
            source.putTemplate('other', 'Private', 'image/svg+xml', Buffer.from('<svg/>'))
            source.putSnapshot('owner', doc, retired, checkpoint)
            source.putSnapshot('other', doc, retired, checkpoint)
            source.appendOps('owner', doc, retired, [wire], 'browser')
            source.db.run('VACUUM INTO ?', [snapshot])
            source.db.run('UPDATE pages SET bytes = ?', [RmDocument.empty(crypto.randomUUID()).serialize()])
            source.db.run('VACUUM INTO ?', [snapshot + '.bad'])
        } finally { source.close() }
        const { rewriteOpStorage } = await import(join(root, 'apps/cloud/src/op-storage.ts'))
        expect(rewriteOpStorage(snapshot, 'pack').rows).toBe(1)
        cpSync(live + '-files', snapshot + '-files', { recursive: true })
        cpSync(live + '-files', snapshot + '.bad-files', { recursive: true })
        expect(await run('--prepare', snapshot + '.bad')).toBe(1)
        expect(existsSync(key)).toBe(false)
        expect(existsSync(cache)).toBe(false)
        expect(await run('--prepare')).toBe(0)
        await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
        const { key: api } = await cloud.store.mintApiKey('owner', 'verify migration')
        const upload = Bun.spawn(['device/target/release/examples/bridge', '--publish-initial'], {
            env: { WEFT_RELAY: relay, WEFT_CACHE: cache, WEFT_KEY_FILE: key, WEFT_API_KEY: api },
        })
        expect(await upload.exited).toBe(0)
        const view = await Library.recover(await Bun.file(key).text(), relay, async () => api, new MemoryStorage())
        try {
            expect(JSON.parse(Buffer.from((await view.templates())!).toString()))
                .toEqual({ Grid: ['', 'svg', Buffer.from('<svg/>').toString('base64')] })
        } finally { view.close() }
        expect(await run('--extract-originals')).toBe(0)
        const rows = readFileSync(output, 'utf8').trim().split('\n').map(line => JSON.parse(line).row)
        expect(rows.find(r => r.file === page + '.rm')?.bytes.base64).toBe(Buffer.from(different).toString('base64'))
        expect(rows.find(r => r.page === page && !r.file)?.bytes.base64).toBe(Buffer.from(ink).toString('base64'))
        for (const p of [retired, local]) {
            expect(rows.find(r => r.file === p + '.rm')?.bytes.base64).toBe(Buffer.from(ink).toString('base64'))
            expect(rows.find(r => r.page === p && r.file === photo)?.bytes.base64).toBe(Buffer.from(image).toString('base64'))
        }
        expect(rows.some(r => r.page === unknown)).toBe(false)
        const older = rows.filter(r => r.page === retired && !r.file)
        expect(older.map(r => (r.bytes ?? r.op).base64).sort()).toEqual([
            Buffer.from(checkpoint).toString('base64'), wire.toString('base64'),
        ].sort())
        rmSync(output)
        truncateSync(join(cache, (await Bun.file(key + '.originals').json()).id), 30)
        expect(await run('--extract-originals')).toBe(1)
        expect(existsSync(output)).toBe(false)
    } finally { await cloud.stop(); rmSync(dir, { recursive: true, force: true }) }
}, 20000)

test('offline history preserves checkpoint identity, reverted photos and page templates', async () => {
    const { CloudStore, encodeSnapshot } = await reader()
    await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    const document = crypto.randomUUID(), page = crypto.randomUUID(), authorUuid = crypto.randomUUID()
    const scene = RmDocument.empty(authorUuid)
    const blank = scene.serialize()
    for (let length = 1; length <= 7; length++) {
        const partial = Buffer.concat([blank, Buffer.alloc(length)])
        expect(() => recoveryPage(partial)).toThrow('Incomplete native block header')
    }
    const malformed = Uint8Array.from([...blank.slice(0, 43), 0, 0, 0, 0, 0, 1, 2, 5])
    expect(() => recoveryPage(malformed)).toThrow('Unreadable native block')
    const assetUuid = crypto.randomUUID(), filename = assetUuid + '.png'
    applyOps(scene, { shapes: [] }, [{
        type: 'insert-image', assetUuid, filename,
        vertices: [0, 0, 0, 0, 80, 0, 1, 0, 80, 60, 1, 1, 0, 60, 0, 1],
    }], { authorUuid })
    const drawn = await Bun.file('fixtures/ferrari-bridge-real-page.rm').bytes()
    const image = await Bun.file('fixtures/test-photo.png').bytes()
    const dir = mkdtempSync(join(tmpdir(), 'weft-history-'))
    const snapshot = join(dir, 'source')
    const source = new CloudStore(snapshot)
    const readHistory = async (user = 'owner') => {
        for await (const { book } of catalogue(source, user, snapshot, dir)) {
            expect(JSON.parse(Buffer.from(book!.content).toString()).cPages.pages[0].template.value).toBe('Grid')
            return Array.from(book!.history)
        }
        throw Error('Missing notebook')
    }
    try {
        const library = JSON.stringify({ documents: [
            { id: document, type: 'notebook', name: 'Old book', pages: [{ id: page, template: 'Grid' }] },
        ] })
        source.putDocuments('owner', library)
        source.putDocuments('earlier', library)
        source.putAsset('earlier', document, page, filename, image)
        mkdirSync(join(dir, document, page), { recursive: true })
        writeFileSync(join(dir, document, page + '.rm'), scene.serialize())
        await expect(readHistory()).rejects.toThrow('Incomplete or damaged page history')
        await expect(readHistory('earlier')).rejects.toThrow('Incomplete or damaged page history')
        const photo = join(dir, document, page, filename)
        writeFileSync(photo, Uint8Array.of(1))
        await expect(readHistory('earlier')).rejects.toThrow('Incomplete or damaged page history')
        writeFileSync(photo, image)
        const tablet = Object.fromEntries(JSON.parse((await readHistory())[0]!))
        expect(tablet[page + '/' + filename]).toBe(Buffer.from(image).toString('base64'))

        expect(source.renameNotebookPage('owner', document, page, 'Introduction')).toBe(true)

        // The tablet photo can't fill a hole in a retained checkpoint.
        const alias = RmDocument.empty(authorUuid)
        alias.resolveAuthor(crypto.randomUUID())
        for (const b of alias.blocks) if (b.type === 'authorIds') b.authors.set(2, authorUuid)
        expect(() => recoveryPage(alias.serialize(), true)).toThrow('Ambiguous page author')
        const line = RmDocument.parse(drawn).blocks.find(b => b.type === 'sceneLineItem' && b.line)
        if (line?.type !== 'sceneLineItem' || !line.line) throw Error('Missing stroke fixture')
        const clock = scene.appendLine(line.line, { authorUuid }).itemId.part2
        const label = {
            shapeId: 'shape:label', kind: 'text', props: { text: 'Label' }, x: 1, y: 2, rotation: 0,
            version: { actor: 'writer', ts: 1 }, state: 'live', renderRevision: 'rev',
            rendered: [
                { partKey: 'missing', contentHash: 'old', items: [{ authorUuid, clock: 9999 }] },
                { partKey: 'mixed', contentHash: 'old', items: [{ authorUuid, clock }, { authorUuid, clock: 9999 }] },
            ],
        }
        const snapshots = [scene.serialize(), drawn].map((rm, i) =>
            source.putSnapshot('owner', document, page, encodeSnapshot(rm, { shapes: i ? [] : [label] })))
        await expect(readHistory()).rejects.toThrow('Incomplete or damaged page history')
        source.putAsset('owner', document, page, filename, image)
        source.revertToSnapshot('owner', document, page, snapshots[0]!)
        writeFileSync(photo, Uint8Array.of(2))
        expect([...tabletOriginals(source, 'owner', snapshot, dir)].map(row => row.file)).toContain(filename)
        writeFileSync(photo, image)
        expect([...tabletOriginals(source, 'owner', snapshot, dir)].map(row => row.file)).not.toContain(filename)
        const rows = (await readHistory()).map(row => Object.fromEntries(JSON.parse(row).map(
            ([name, data]: [string, string]) => [name, Buffer.from(data, 'base64')])))
        expect(rows.shift()!['page-' + page + '/name'].toString()).toBe('Introduction')
        expect(rows.slice(0, 2).map(r => JSON.parse(r['origin/point']).point.snapSeq)).toEqual(snapshots)
        expect(rows[0]![page + '/' + filename]).toEqual(Buffer.from(image))
        expect(rows[0]![page + '/ink']).toEqual(Buffer.from(scene.serialize()))
        expect(rows[1]![page + '/ink']).toEqual(Buffer.from(drawn))
        expect(rows.at(-1)![page + '/ink']).toEqual(rows[0]![page + '/ink'])
        expect(JSON.parse(rows.at(-1)!['origin/point']).overlay).toEqual({ shapes: [label] })
        expect(JSON.parse(rows.at(-1)![page + '/overlay'])).toEqual({ shapes: [{ ...label, rendered: [
            { partKey: 'mixed', contentHash: '', items: [{ authorUuid, clock }] },
        ] }] })

        const invalid = structuredClone(label)
        invalid.rendered[0]!.items[0]!.clock = clock
        source.putDocuments('duplicate', library)
        source.putAsset('duplicate', document, page, filename, image)
        source.putSnapshot('duplicate', document, page, encodeSnapshot(scene.serialize(), { shapes: [invalid] }))
        await expect(readHistory('duplicate')).rejects.toThrow('Incomplete or damaged page history')
        const cloud = await relayFixture()
        try {
            const relay = 'http://127.0.0.1:' + cloud.port
            const cache = join(dir, 'sealed'), key = join(dir, 'key')
            await prepare(relay, cache, key, catalogue(source, 'owner', snapshot, dir))
            const { key: api } = await cloud.store.mintApiKey('owner', 'migration')
            const publish = Bun.spawn(['device/target/release/examples/bridge', '--publish-initial'], {
                env: { WEFT_RELAY: relay, WEFT_CACHE: cache, WEFT_KEY_FILE: key, WEFT_API_KEY: api },
                stdout: 'ignore', stderr: 'inherit',
            })
            expect(await publish.exited).toBe(0)
            const view = await Library.recover(await Bun.file(key).text(), relay, async () => api, new MemoryStorage())
            try {
                const { book, tip } = await view.open(document)
                const read = async (name: string) => JSON.parse(Buffer.from((await book.read(tip, name))!).toString())
                expect((await read('origin/point')).overlay).toEqual({ shapes: [label] })
                expect(await read(page + '/overlay')).toEqual(JSON.parse(rows.at(-1)![page + '/overlay']))
                expect(await book.read(tip, page + '/' + filename)).toEqual(image)
                book.close()
            } finally { view.close() }
        } finally { await cloud.stop() }

        source.appendOps('owner', document, page, [Buffer.from('{"op":"future-page-change"}')], 'browser')
        await expect(readHistory()).rejects.toThrow('cannot replay')
    } finally {
        source.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

test('a tablet image can link to one regular file within its own page', async () => {
    const { CloudStore } = await reader()
    await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    const dir = mkdtempSync(join(tmpdir(), 'weft-photo-'))
    const snapshot = join(dir, 'source')
    const db = new CloudStore(snapshot)
    try {
        const doc = crypto.randomUUID(), page = crypto.randomUUID(), assetUuid = crypto.randomUUID()
        const name = assetUuid + '.png', folder = join(dir, doc, page), alias = join(folder, name)
        const image = await Bun.file('fixtures/test-photo.png').bytes()
        const scene = RmDocument.empty(page)
        applyOps(scene, { shapes: [] }, [{
            type: 'insert-image', assetUuid, filename: name,
            vertices: [0, 0, 0, 0, 80, 0, 1, 0, 80, 60, 1, 1, 0, 60, 0, 1],
        }], { authorUuid: page })
        db.putDocuments('owner', JSON.stringify({ documents: [{ id: doc, name: 'Photos', type: 'notebook', pages: [{ id: page }] }] }))
        mkdirSync(join(folder, 'local'), { recursive: true })
        writeFileSync(folder + '.rm', scene.serialize())
        const originals = () => [...tabletOriginals(db, 'owner', snapshot, dir)]
        const fallback = async () => {
            for await (const { book } of catalogue(db, 'owner', snapshot, dir))
                return Object.fromEntries(JSON.parse([...book!.history][0]!))[page + '/' + name]
        }
        const target = join(folder, 'local/image')
        writeFileSync(target, image)
        symlinkSync('local/image', alias)
        expect(await fallback()).toBe(Buffer.from(image).toString('base64'))
        expect(originals()).toEqual([{ doc, page, file: name, bytes: Buffer.from(image) }])
        db.putAsset('owner', doc, page, name, image)
        expect(originals()).toEqual([])
        writeFileSync(target, Uint8Array.of(1))
        expect(originals()[0]!.bytes).toEqual(Buffer.from([1]))
        await expect(fallback()).rejects.toThrow('Incomplete or damaged page history')
        writeFileSync(target, image)
        linkSync(target, join(folder, 'other'))
        expect(originals).toThrow()
        rmSync(join(folder, 'other'))
        writeFileSync(join(folder, 'direct'), image)
        writeFileSync(join(dir, doc, 'outside'), image)
        symlinkSync('direct', join(folder, 'second'))
        symlinkSync('local', join(folder, 'nested'))
        for (const invalid of ['../outside', 'missing', 'local', target, 'second', 'nested/image', 'local/../direct', 'local//image']) {
            rmSync(alias)
            symlinkSync(invalid, alias)
            expect(originals).toThrow()
            await expect(fallback()).rejects.toThrow()
        }
        for (const valid of ['direct', './direct']) {
            rmSync(alias)
            symlinkSync(valid, alias)
            expect(await fallback()).toBe(Buffer.from(image).toString('base64'))
        }
        truncateSync(join(folder, 'direct'), (20 << 20) + 1)
        expect(originals).toThrow()
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('a newer web open follows the native page ID with or without a lastOpened register', async () => {
    const { CloudStore } = await reader()
    await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    const dir = mkdtempSync(join(tmpdir(), 'weft-open-')), snapshot = join(dir, 'source')
    const db = new CloudStore(snapshot)
    try {
        const id = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID()
        const doc = { id, type: 'notebook', name: 'Notes', parent: '', createdTime: 1, pages: [{ id: first }, { id: second }] }
        db.putDocuments('owner', JSON.stringify({ documents: [doc] }))
        db.recordWebOpen('owner', id, second)
        const [meta, content] = JSON.parse(Buffer.from(new_catalogue(json(doc))).toString())
        writeFileSync(join(dir, id + '.metadata'), json(meta))
        const read = async () => {
            writeFileSync(join(dir, id + '.content'), json(content))
            const [item] = await Array.fromAsync(catalogue(db, 'owner', snapshot, dir))
            expect(JSON.parse(item!.metadata).lastOpenedPage).toBe(1)
            return Buffer.from(item!.book!.content)
        }
        const timestamp = content.cPages.lastOpened.timestamp
        expect(JSON.parse((await read()).toString()).cPages.lastOpened).toEqual({ timestamp, value: second })
        delete content.cPages.lastOpened
        expect(await read()).toEqual(json(content))
        // v1 listed live rows in file order. v2 uses each row’s position.
        const rows = content.cPages.pages.reverse()
        const pages = rows.map((row: { id: string; idx: { value: string } }) =>
            ({ id: row.id, nativeIndex: row.idx.value }))
        db.putDocuments('owner', JSON.stringify({ documents: [{ ...doc, pages }] }))
        rows.splice(1, 0, { id: crypto.randomUUID(), deleted: { value: 1 } })
        expect(await read()).toEqual(json(content))
        for (const position of ['bc', 'aa']) {
            rows[0].idx.value = position
            await expect(read()).rejects.toThrow('Page order differs')
        }
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('private tablet files never fill a gap in a direct or inherited exclusion', async () => {
    const { CloudStore } = await reader()
    await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    const dir = mkdtempSync(join(tmpdir(), 'weft-held-')), snapshot = join(dir, 'old')
    const db = new CloudStore(snapshot)
    const folder = crypto.randomUUID(), doc = crypto.randomUUID(), page = crypto.randomUUID()
    const read = () => Array.fromAsync(catalogue(db, 'owner', snapshot, dir))
    try {
        db.putDocuments('owner', JSON.stringify({ documents: [
            { id: doc, type: 'notebook', name: 'Saved', pages: [{ id: page }], parent: folder, lastOpened: 1 },
            { id: folder, type: 'folder', name: 'Private' },
        ] }))
        db.recordWebOpen('owner', doc, page)
        db.setSyncExclusions('owner', [folder])
        db.setSyncExclusions('other', [crypto.randomUUID()])
        mkdirSync(join(dir, doc))
        writeFileSync(join(dir, doc + '.metadata'), 'private')
        writeFileSync(join(dir, doc, page + '.rm'), RmDocument.empty(crypto.randomUUID()).serialize())
        const [child, parent] = await read()
        expect(child!.excluded).toBeUndefined()
        expect(parent!.excluded).toBe(true)
        expect(() => Array.from(child!.book!.history)).toThrow('excluded item')
        const saved = RmDocument.empty(crypto.randomUUID()).serialize()
        db.putPage('owner', doc, page, '', saved, 'tablet')
        expect([...tabletOriginals(db, 'owner', snapshot, dir)]).toEqual([])
        db.setSyncExclusions('owner', [folder, doc])
        expect([...tabletOriginals(db, 'owner', snapshot, dir)]).toEqual([])
        const direct = (await read())[0]!
        expect(direct.excluded).toBe(true)
        expect(JSON.parse(direct.metadata).lastOpened).toBe(String(db.webOpens('owner')[0].at))
        expect(JSON.parse(Buffer.from(direct.book!.content).toString()).cPages.lastOpened.value).toBe(page)
        const first = Object.fromEntries(JSON.parse(Array.from(direct.book!.history)[0]!))
        expect(first[page + '/ink']).toBe(Buffer.from(saved).toString('base64'))
        db.setSyncExclusions('owner', [])
        writeFileSync(join(dir, doc, page + '.rm'), 'unreadable tablet page')
        expect(() => [...tabletOriginals(db, 'owner', snapshot, dir)]).toThrow()
        db.putDocuments('owner', JSON.stringify({ documents: [
            { id: doc, type: 'notebook', name: 'Saved', pages: [{ id: page }], parent: folder, deleted: true },
            { id: folder, type: 'folder', name: 'Private' },
        ] }))
        writeFileSync(join(dir, doc + '.metadata'), json({ visibleName: 'Saved', type: 'DocumentType', parent: 'trash' }))
        expect([...tabletOriginals(db, 'owner', snapshot, dir)]).toEqual([])
        const removed = (await read())[0]!
        expect(removed.trashed_by).toEqual(['legacy'])
        expect(JSON.parse(removed.metadata).parent).toBe(folder)
        expect(Object.fromEntries(JSON.parse(Array.from(removed.book!.history)[0]!))[page + '/ink']).toBe(Buffer.from(saved).toString('base64'))
        db.putDocuments('owner', JSON.stringify({ documents: [
            { id: doc, type: 'epub', name: 'Book', pages: [{ id: page }], parent: folder },
            { id: folder, type: 'folder', name: 'Private', deleted: true },
        ] }))
        expect([...tabletOriginals(db, 'owner', snapshot, dir)]).toEqual([])
        await expect(read()).rejects.toThrow('Restore the EPUBs and PDFs in Trash')
        db.setSyncExclusions('owner', [crypto.randomUUID()])
        await expect(read()).rejects.toThrow('excluded item')
        db.setSyncExclusions('owner', [folder])
        db.db.run("INSERT INTO device_excluded_present(user_id,device,doc) VALUES ('owner','a',?)", [crypto.randomUUID()])
        await expect(read()).rejects.toThrow('excluded item')
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('the same prepared library resumes with a replacement Settings key', async () => {
    await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    const dir = mkdtempSync(join(tmpdir(), 'weft-import-'))
    const cache = join(dir, 'sealed'), key = join(dir, 'key')
    const cloud = await relayFixture()
    let interrupt = true, unavailable = false
    const proxy = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
        if (unavailable) return new Response(null, { status: 503 })
        const response = await cloud.fetch(req)
        if (interrupt && response.ok && req.url.endsWith('/append')) {
            // Lose the committed response and the follow-up receipt check.
            interrupt = false
            unavailable = true
            return new Response(null, { status: 502 })
        }
        return response
    } })
    const relay = 'http://127.0.0.1:' + proxy.port
    try {
        const page = crypto.randomUUID()
        const [meta, content] = JSON.parse(Buffer.from(new_catalogue(json({
            name: 'Survey', parent: '', createdTime: Date.now(), orientation: 'portrait', pages: [{ id: page }],
        }))).toString())
        const ink = RmDocument.empty(crypto.randomUUID()).serialize()
        const document = crypto.randomUUID()
        const original = { metadata: JSON.stringify(meta), book: { content: json(content), history: [record([[page + '/ink', ink]])] } }
        const revision = await prepare(relay, cache, key, [
            { ...original, document: crypto.randomUUID(), excluded: true, trashed_by: ['legacy'] },
            { ...original, document, trashed_by: ['legacy'],
                book: { ...original.book, content: json({ ...content, fileType: '' }) } },
        ])
        const pack = await importApiKey(Bun.file(key), relay)
        const issue = () => cloud.store.mintApiKey('owner', 'migration')
        const publish = (api: string) => Bun.spawn(['device/target/release/examples/bridge', '--publish-initial'], {
            env: { WEFT_RELAY: relay, WEFT_CACHE: cache, WEFT_API_KEY_FILE: '-' },
            stdin: new Blob([pack(api), '\n']), stdout: 'ignore', stderr: 'ignore',
        }).exited
        const first = await issue()
        expect(await publish(first.key)).not.toBe(0)
        expect(unavailable).toBe(true)
        unavailable = false
        const { library } = await Bun.file(key).json()
        const coverage = async (token: string) => {
            const response = await fetch(relay + '/api/encrypted/v3/' + library + '/inventory', {
                headers: { Authorization: 'Bearer ' + token },
            })
            expect(response.ok).toBe(true)
            return (await response.json() as { have: unknown[] }).have
        }
        expect(await coverage(first.key)).toEqual([])
        await cloud.store.revoke('owner', 'apikey', first.id)
        expect(await publish(first.key)).not.toBe(0)
        const next = await issue()
        expect(await publish(next.key)).toBe(0)
        expect(await publish(next.key)).toBe(0)
        expect(await coverage(next.key)).toHaveLength(1)
        expect((await Bun.file(key).json()).revision).toBe(revision)
        const disk = new MemoryStorage()
        const view = await Library.recover(await Bun.file(key).text(), relay, async () => next.key, disk)
        try {
            expect(view.list(true)).toHaveLength(0)
            const paused = view.list().find(i => i.excluded)!
            await view.restoreItem(paused.document, paused.restoreRevision!)
            expect(view.list().find(i => i.document === paused.document)).toMatchObject({ excluded: 'item' })
            expect(view.list(true)).toHaveLength(0)
            const item = view.list().find(i => i.document === document)!
            const saved = await view.previewTrash(document)
            await expect(saved.book.saveText(saved.tip, page, 'private')).rejects.toThrow(/Read[- ]only/i)
            await expect(saved.book.branchLog()).rejects.toThrow(/Read[- ]only/i)
            expect(await saved.book.pending()).toHaveLength(0)
            await view.restoreItem(document, item.restoreRevision!)
            await expect(view.restoreItem(document, item.restoreRevision!)).rejects.toMatchObject({ status: 409 })
            const restored = await view.open(document)
            expect(restored.tip).toBe(saved.tip)
            expect(Buffer.from((await restored.book.read(restored.tip, 'content'))!).toString())
                .toBe(JSON.stringify({ ...content, fileType: '' }))
            // An old preview cannot modify the restored notebook or deliver another tab's queued edit.
            await expect(saved.book.updateText(saved.tip, page, 'private')).rejects.toThrow(/Read[- ]only/i)
            await expect(saved.book.publish(saved.tip)).rejects.toThrow(/Read[- ]only/i)
            await restored.book.saveText(restored.tip, page, 'intended')
            await saved.book.exchangeEditor()
            expect(await restored.book.pending()).toHaveLength(1)
            const other = await Library.recover(await Bun.file(key).text(), relay, async () => next.key, new MemoryStorage())
            try {
                const unopened = await other.open(document)
                expect(await unopened.book.text(unopened.tip, page)).toBe('')
                unopened.book.close()
            } finally { other.close() }
            await restored.book.exchangeEditor()
            await saved.book.pull()
            expect(await saved.book.text(saved.tip, page)).toBe('')
            expect(await saved.book.text(saved.book.head(saved.library)!, page)).toBe('intended')
            saved.book.close()
            restored.book.close()
        } finally { view.close() }
    } finally { proxy.stop(true); await cloud.stop(); rmSync(dir, { recursive: true, force: true }) }
}, 20000)

test('legacy notebooks with implicit type keep their original catalogue and reject ambiguous sources', async () => {
    const { CloudStore } = await reader()
    await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    const dir = mkdtempSync(join(tmpdir(), 'weft-legacy-notebook-'))
    const snapshot = join(dir, 'source')
    const db = new CloudStore(snapshot)
    const id = crypto.randomUUID(), page = crypto.randomUUID()
    const content = join(dir, id + '.content')
    const read = () => Array.fromAsync(catalogue(db, 'owner', snapshot, dir))
    try {
        db.putDocuments('owner', JSON.stringify({ documents: [{ id, type: 'notebook', name: 'Notes', pages: [{ id: page }] }] }))
        db.putPage('owner', id, page, '', RmDocument.empty(page).serialize(), 'tablet')
        for (const fileType of [undefined, '']) {
            const bytes = JSON.stringify({ fileType, pages: [page] }, null, 2)
            writeFileSync(content, bytes)
            const [item] = await read()
            expect(Buffer.from(item!.book!.content).toString()).toBe(bytes)
            expect(readFileSync(content, 'utf8')).toBe(bytes)
        }
        await prepare('https://relay.invalid', join(dir, 'cache'), join(dir, 'key'), await read())
        writeFileSync(content, json({ pages: [page], redirectionPageMap: [0] }))
        await expect(read()).rejects.toThrow('original document type')
        writeFileSync(content, json({ pages: [page] }))
        writeFileSync(join(dir, id + '.pdf'), 'original')
        await expect(read()).rejects.toThrow('original document type')
    } finally {
        db.close()
        rmSync(dir, { recursive: true, force: true })
    }
})

test('browser recovery reopens the saved PDF sheets, rendered EPUB and Trash with their original IDs', async () => {
    const { root, CloudStore, encodeSnapshot } = await reader()
    const { colorPagesPdf } = await import('../../e2e/pdf-fixture')
    await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    const dir = mkdtempSync(join(tmpdir(), 'weft-browser-view-'))
    const cloud = await relayFixture()
    const relay = 'http://127.0.0.1:' + cloud.port
    const cache = join(dir, 'cache'), key = join(dir, 'key'), snapshot = join(dir, 'snapshot')
    const db = new CloudStore(join(dir, 'source'))
    try {
        const sheet = () => ({ id: crypto.randomUUID() })
        const docs = ['pdf', 'epub', 'pdf'].map((type, i) => ({
            id: crypto.randomUUID(), type, name: 'Saved ' + i, parent: '', deleted: i === 2,
            pages: [{ ...sheet(), fileIndex: 1 }, { ...sheet(), name: 'Note' }, { ...sheet(), fileIndex: 0 }],
        }))
        db.putDocuments('owner', JSON.stringify({ documents: docs }))
        const ink = await Bun.file('fixtures/ferrari-bridge-real-page.rm').bytes()
        const sources = docs.map((_, i) => colorPagesPdf(['1 0 0', '0 0 ' + (i + 1) / 4]))
        for (const [i, doc] of docs.entries()) {
            db.putFile('owner', doc.id, sources[i]!)
            db.putSnapshot('owner', doc.id, doc.pages[1]!.id, encodeSnapshot(ink, { shapes: [] }))
        }
        db.db.run('VACUUM INTO ?', [snapshot])
        cpSync(join(dir, 'source-files'), snapshot + '-files', { recursive: true })
        const run = (command: string, tablet = '') => Bun.spawnSync([process.execPath, '--no-env-file', '--no-install',
            'tools/migrate/index.ts', command], { env: { WEFT_LEGACY_ROOT: root, WEFT_SNAPSHOT: snapshot, WEFT_ACCOUNT: 'owner',
                WEFT_RELAY: relay, WEFT_CACHE: cache, WEFT_KEY_FILE: key, WEFT_TABLET: tablet } })
        expect(run('--prepare').stderr.toString()).toContain('Trash')
        expect(run('--prepare-browser-view', dir).stderr.toString()).toContain('Unset WEFT_TABLET')
        const prepared = run('--prepare-browser-view')
        expect(prepared.exitCode, prepared.stderr.toString()).toBe(0)
        expect(prepared.stderr.toString()).toContain('static PDFs')
        const api = (await cloud.store.mintApiKey('owner', 'migration')).key
        const pack = await importApiKey(Bun.file(key), relay)
        const upload = Bun.spawn(['device/target/release/examples/bridge', '--publish-initial'], {
            env: { WEFT_RELAY: relay, WEFT_CACHE: cache, WEFT_API_KEY_FILE: '-' },
            stdin: new Blob([pack(api), '\n']),
        })
        expect((await new Response(upload.stdout).text()).trim()).toBe(prepared.stdout.toString().trim())
        expect(await upload.exited).toBe(0)
        const view = await Library.recover(await Bun.file(key).text(), relay, async () => api, new MemoryStorage())
        try {
            expect(view.list(true)).toHaveLength(2)
            for (const [i, doc] of docs.entries()) {
                const item = view.list().find(it => it.document === doc.id)!
                expect(item.kind).toBe('pdf')
                expect(item.metadata.visibleName).toBe(doc.name)
                expect(!!item.trashed).toBe(doc.deleted)
                const { book, tip } = doc.deleted ? await view.previewTrash(doc.id) : await view.open(doc.id)
                try {
                    expect(await book.read(tip, 'pdf')).toEqual(new Uint8Array(sources[i]!))
                    expect(await book.read(tip, 'epub')).toBeFalsy()
                    expect(await book.pages(tip)).toEqual(doc.pages.map(p => p.id))
                    const note = doc.pages[1]!.id
                    expect((await book.pageNames(tip))[note]).toBe('Note')
                    expect(await book.read(tip, note + '/ink')).toEqual(ink)
                    for (const [n, p] of doc.pages.entries())
                        expect((await book.page(tip, p.id, true)).source?.fileIndex).toBe([1, null, 0][n])
                } finally { book.close() }
                if (doc.deleted) await view.restoreItem(doc.id, item.restoreRevision!)
            }
            expect(view.list(true)).toHaveLength(3)
        } finally { view.close() }
    } finally { db.close(); await cloud.stop(); rmSync(dir, { recursive: true, force: true }) }
}, 20000)

test('browser recovery never invents a PDF mapping or an absent source', async () => {
    const { CloudStore } = await reader()
    const { onePagePdf } = await import('../../e2e/pdf-fixture')
    await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    const dir = mkdtempSync(join(tmpdir(), 'weft-browser-map-')), snapshot = join(dir, 'source')
    const db = new CloudStore(snapshot)
    try {
        const id = crypto.randomUUID(), page = crypto.randomUUID()
        const set = (pages: object[]) => db.putDocuments('owner', JSON.stringify({ documents: [
            { id, type: 'pdf', name: 'Book', parent: '', pages },
        ] }))
        const read = (browser = true) => Array.fromAsync(catalogue(db, 'owner', snapshot, undefined, browser))
        set([{ id: page, fileIndex: 0 }])
        await expect(read()).rejects.toThrow('Original source required')
        db.putFile('owner', id, onePagePdf())
        await expect(read(false)).rejects.toThrow('Original catalogue required')
        expect(await read()).toHaveLength(1)
        for (const fileIndex of [undefined, -1, 0.5, 1, '0', null]) {
            set([{ id: page, fileIndex }])
            await expect(read()).rejects.toThrow('browser page map')
        }
        set([{ id: page, fileIndex: 0 }, { id: crypto.randomUUID(), template: 'Grid' }])
        await expect(read()).rejects.toThrow('browser page map')
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('tablet upgrade limits the Trash exception to an explicitly archived, empty PDF marker', async () => {
    const { root, CloudStore, encodeSnapshot } = await reader()
    const { onePagePdf } = await import('../../e2e/pdf-fixture')
    await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    const dir = mkdtempSync(join(tmpdir(), 'weft-tablet-trash-'))
    const tablet = join(dir, 'tablet'), cache = join(dir, 'sealed'), key = join(dir, 'key')
    const db = new CloudStore(join(dir, 'source'))
    const make = (name: string, deleted: boolean) => ({
        id: crypto.randomUUID(), name, type: 'pdf', deleted, parent: '', pages: [{ id: crypto.randomUUID(), fileIndex: 0 }],
    })
    const kept = make('Saved', true), empty = make('Unsynced', true), paused = make('Only on relay', false)
    const active = { id: crypto.randomUUID(), name: 'Folder', parent: '', type: 'folder' }
    const cloud = await relayFixture()
    const relay = 'http://127.0.0.1:' + cloud.port
    const snapshot = () => {
        const path = join(dir, crypto.randomUUID())
        db.db.run('VACUUM INTO ?', [path])
        cpSync(join(dir, 'source-files'), path + '-files', { recursive: true })
        return path
    }
    const run = (source: string, mode = '--prepare-tablet-upgrade', archive: string = empty.id) =>
        Bun.spawnSync([process.execPath, '--no-env-file', '--no-install', 'tools/migrate/index.ts', mode], { env: {
            WEFT_LEGACY_ROOT: root, WEFT_SNAPSHOT: source, WEFT_ACCOUNT: 'owner', WEFT_TABLET: tablet,
            WEFT_RELAY: relay, WEFT_CACHE: cache, WEFT_KEY_FILE: key, WEFT_OUTPUT: join(dir, 'originals'),
            WEFT_ARCHIVE_EMPTY_TRASH_PDF: archive, WEFT_PAUSE_RELAY_PDF: paused.id,
        } })
    try {
        mkdirSync(tablet)
        const pdf = onePagePdf(), ink = RmDocument.empty(crypto.randomUUID()).serialize()
        const page = kept.pages[0]!.id
        db.putDocuments('owner', JSON.stringify({ documents: [active, kept, empty, paused] }))
        for (const doc of [kept, paused]) db.putFile('owner', doc.id, pdf)
        db.putSnapshot('owner', kept.id, page, encodeSnapshot(ink, { shapes: [] }))
        // Neither a newer private page nor an unusable local source may
        // contribute bytes to the imported Trash document.
        for (const item of [kept, empty]) {
            mkdirSync(join(tablet, item.id))
            writeFileSync(join(tablet, item.id, item.pages[0]!.id + '.rm'), 'private')
            writeFileSync(join(tablet, item.id + '.pdf'), 'private')
            writeFileSync(join(tablet, item.id + '.metadata'), 'private')
        }
        const input = snapshot()
        expect(run(input, '--prepare').exitCode).toBe(1)
        expect(run(input, '--prepare-tablet-upgrade', '').exitCode).toBe(1)
        writeFileSync(join(tablet, paused.id + '.metadata'), 'present')
        expect(run(input).stderr.toString()).toContain('relay-only PDF')
        rmSync(join(tablet, paused.id + '.metadata'))
        db.putDocuments('owner', JSON.stringify({ documents: [active, { ...kept, pages: [{ id: page }] }, empty, paused] }))
        expect(run(snapshot()).stderr.toString()).toContain('explicit source index')
        db.putPage('owner', empty.id, crypto.randomUUID(), '', ink, 'tablet')
        expect(run(snapshot()).stderr.toString()).toContain('has saved data')
        expect(existsSync(key)).toBe(false)
        const prepared = run(input)
        expect(prepared.exitCode, prepared.stderr.toString()).toBe(0)
        expect(run(input, '--extract-originals').exitCode).toBe(0)
        const rows = readFileSync(join(dir, 'originals'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
        expect(JSON.parse(rows.find(r => r.table === 'documents').row.json).documents).toContainEqual(empty)
        expect(rows.some(r => r.table === 'tablet_files')).toBe(false)
        const pack = await importApiKey(Bun.file(key), relay)
        const api = (await cloud.store.mintApiKey('owner', 'migration')).key
        expect(await Bun.spawn(['device/target/release/examples/bridge', '--publish-initial'], {
            env: { WEFT_RELAY: relay, WEFT_CACHE: cache, WEFT_API_KEY_FILE: '-' },
            stdin: new Blob([pack(api), '\n']), stdout: 'ignore',
        }).exited).toBe(0)
        const view = await Library.recover(await Bun.file(key).text(), relay, async () => api, new MemoryStorage())
        try {
            expect(view.list().some(e => e.document === empty.id)).toBe(false)
            expect(view.list().find(e => e.document === paused.id)?.excluded).toBe('item')
            const { book, tip } = await view.previewTrash(kept.id)
            try {
                expect(await book.read(tip, 'pdf')).toEqual(new Uint8Array(pdf))
                expect(await book.read(tip, page + '/ink')).toEqual(ink)
                expect((await book.page(tip, page)).source?.fileIndex).toBe(0)
            } finally { book.close() }
            await view.setSync(paused.id, true)
            expect(view.list(true).map(e => e.document)).toContain(paused.id)
        } finally { view.close() }
    } finally { db.close(); await cloud.stop(); rmSync(dir, { recursive: true, force: true }) }
}, 20000)

test('a reordered PDF keeps its native page positions and the source for each annotation', async () => {
    const { CloudStore } = await reader()
    const { colorPagesPdf } = await import('../../e2e/pdf-fixture')
    await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    const dir = mkdtempSync(join(tmpdir(), 'weft-pdf-order-')), snapshot = join(dir, 'source')
    const db = new CloudStore(snapshot)
    try {
        const id = crypto.randomUUID(), first = crypto.randomUUID(), second = crypto.randomUUID()
        const pages = [{ id: first, fileIndex: 0 }, { id: second, fileIndex: 1 }]
        const doc = { id, type: 'pdf', name: 'Notes', parent: '', createdTime: 1, pages, pdfPageMapVerified: true }
        db.putDocuments('owner', JSON.stringify({ documents: [doc] }))
        db.putFile('owner', id, colorPagesPdf(['1 0 0', '0 0 1']))
        db.putPage('owner', id, first, '', RmDocument.empty(first).serialize(), 'tablet')
        const [meta, content] = JSON.parse(Buffer.from(new_catalogue(json({ ...doc, pdfPages: 2 }))).toString())
        writeFileSync(join(dir, id + '.metadata'), json(meta))
        const read = async () => {
            writeFileSync(join(dir, id + '.content'), json(content))
            return Array.fromAsync(catalogue(db, 'owner', snapshot, dir))
        }
        expect(await read()).toHaveLength(1)
        // The v1 tablet lists live rows in their stored order, with a source
        // index on each PDF page. Only notebooks carry nativeIndex.
        content.cPages.pages[0].idx.value = 'bz'
        const items = await read()
        expect(Buffer.from(items[0]!.book!.content)).toEqual(json(content))
        await prepare('https://relay.invalid', join(dir, 'cache'), join(dir, 'key'), items)
        content.cPages.pages[0].redir.value = 1
        await expect(read()).rejects.toThrow('PDF page map changed')
        content.cPages.pages[0].id = crypto.randomUUID()
        await expect(read()).rejects.toThrow('Page order differs')
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('matching Trash PDFs retain tablet clocks and layout without importing a private edit', async () => {
    const { CloudStore, encodeSnapshot } = await reader()
    const { onePagePdf } = await import('../../e2e/pdf-fixture')
    await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    const dir = mkdtempSync(join(tmpdir(), 'weft-trash-'))
    const source = join(dir, 'source'), db = new CloudStore(source)
    const id = crypto.randomUUID(), page = crypto.randomUUID()
    const doc = { id, name: 'PDF', type: 'pdf', deleted: true, parent: '', pages: [{ id: page, fileIndex: 0 }] }
    const [meta, native] = JSON.parse(Buffer.from(new_catalogue(json({ ...doc, pdfPages: 1, createdTime: 2 }))).toString())
    const pdf = onePagePdf(), ink = RmDocument.empty(page).serialize()
    const content = join(dir, id + '.content'), rm = join(dir, id, page + '.rm')
    const layout = join(dir, id + '.pagedata')
    async function read() {
        const items = await Array.fromAsync(catalogue(db, 'owner', source, dir, false, {}))
        const file = items.find(item => item.document === id)!
        const files = new Map(Array.from(file.book!.history).flatMap(line => JSON.parse(line)))
        expect(files.get(page + '/ink')).toBe(Buffer.from(ink).toString('base64'))
        return { body: JSON.parse(Buffer.from(file.book!.content).toString()), metadata: JSON.parse(file.metadata), files }
    }
    try {
        db.putDocuments('owner', JSON.stringify({ documents: [doc,
            { id: crypto.randomUUID(), name: 'Work', type: 'folder', parent: '' }] }))
        db.putFile('owner', id, pdf)
        db.putSnapshot('owner', id, page, encodeSnapshot(ink, { shapes: [] }))
        mkdirSync(join(dir, id))
        writeFileSync(join(dir, id + '.metadata'), json({ ...meta, parent: 'trash' }))
        writeFileSync(join(dir, id + '.pdf'), pdf)
        writeFileSync(rm, ink)
        writeFileSync(layout, 'Blank\n')
        const v1 = { formatVersion: 1, fileType: 'pdf', pages: [page], redirectionPageMap: [0], coverPageNumber: 0 }
        native.cPages.pages[0].idx.timestamp = '1:73'
        for (const body of [v1, native]) {
            writeFileSync(content, json(body))
            const saved = await read()
            expect(saved.body).toEqual(body)
            expect(saved.metadata).toEqual(meta)
            expect(saved.files.get('pagedata')).toBe(Buffer.from('Blank\n').toString('base64'))
        }
        const privateRow = { id: crypto.randomUUID(), deleted: { value: 1 } }
        for (const body of [{ ...v1, redirectionPageMap: [-1] }, { ...native, tags: ['private'] },
            { ...native, cPages: { ...native.cPages, pages: [...native.cPages.pages, privateRow] } }]) {
            writeFileSync(content, json(body))
            expect((await read()).body.coverPageNumber).toBe(-1)
        }
        writeFileSync(content, json(native))
        for (const path of [layout, rm, join(dir, id + '.pdf')]) {
            const original = readFileSync(path)
            writeFileSync(path, 'private')
            const saved = await read()
            expect(saved.body.coverPageNumber).toBe(-1)
            expect(saved.files.has('pagedata')).toBe(false)
            writeFileSync(path, original)
        }
    } finally { db.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('the bridge verifies a signed PDF export and rejects missing or damaged resources', async () => {
    const { onePagePdf } = await import('../../e2e/pdf-fixture')
    const { streamNotebookExport } = await import('../../apps/cloud/src/account-export')
    await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
    const dir = mkdtempSync(join(tmpdir(), 'weft-bridge-'))
    const cloud = await relayFixture()
    const relay = 'http://127.0.0.1:' + cloud.port
    const initial = join(dir, 'initial'), key = join(dir, 'key'), source = join(dir, 'original.pdf')
    const cache = join(dir, 'cache'), tar = join(dir, 'export.tar')
    try {
        mkdirSync(cache)
        const document = crypto.randomUUID(), page = crypto.randomUUID(), folder = crypto.randomUUID()
        const ink = RmDocument.empty(crypto.randomUUID()).serialize()
        const data = onePagePdf(120, 120, 128 << 10)
        writeFileSync(source, data)
        const anchor = await prepare(relay, initial, key, [
            { document: folder, metadata: JSON.stringify({ parent: '', type: 'CollectionType', visibleName: 'Notes' }) },
            { document, metadata: JSON.stringify({ parent: folder, type: 'DocumentType', visibleName: 'Private' }),
                book: { source, content: json({ pages: [page], formatVersion: 1, fileType: 'pdf' }),
                    history: [record([[page + '/ink', ink], ['origin/point', json({ seq: 1 })]])] } },
        ])
        const api = (await cloud.store.mintApiKey('owner', 'bridge')).key
        const run = async (...args: string[]) => {
            const proc = Bun.spawn(['device/target/release/examples/bridge', ...args], {
                env: { WEFT_RELAY: relay, WEFT_KEY_FILE: key, WEFT_API_KEY: api,
                    WEFT_CACHE: args[0] === '--publish-initial' ? initial : cache },
                stdout: 'pipe', stderr: 'pipe',
            })
            const output = await new Response(proc.stdout).text()
            if (await proc.exited) throw Error(await new Response(proc.stderr).text())
            return output.trim()
        }
        expect(await run('--publish-initial')).toBe(anchor)
        expect((await run('--library')).split('\n').map(row => JSON.parse(row).name)).toEqual(['Notes', 'Private'])
        const trace = (await run('--library', document, '--trace')).split('\n').map(row => JSON.parse(row))
        expect(trace).toHaveLength(2)
        expect(trace[0].files).toBeUndefined()
        const edit = JSON.parse(await run('--library', document, trace[0].revision))
        expect(edit.revision).toBe(trace[1].revision)
        expect(edit.files).toContain(page + '/ink')
        const stream = await streamNotebookExport(cloud.store, 'owner', () => {})
        const bytes = Buffer.from(await new Response(stream).arrayBuffer())
        writeFileSync(tar, bytes)
        const restored = await run('--recover-export', tar)
        expect(readFileSync(join(restored, 'files', document + '.pdf'))).toEqual(Buffer.from(data))
        expect(readFileSync(join(restored, 'files', document, page + '.rm'))).toEqual(Buffer.from(ink))
        expect((await Bun.file(join(restored, 'files', document + '.metadata')).json()).parent).toBe(folder)
        writeFileSync(tar, bytes.subarray(0, bytes.length - 512))
        await expect(run('--recover-export', tar)).rejects.toThrow()
        const resource = bytes.indexOf('/objects/')
        expect(resource).toBeGreaterThan(0)
        const offset = resource - resource % 512 + 512
        bytes[offset] = bytes[offset]! ^ 1
        writeFileSync(tar, bytes)
        await expect(run('--recover-export', tar)).rejects.toThrow()
    } finally { await cloud.stop(); rmSync(dir, { recursive: true, force: true }) }
}, 20000)
