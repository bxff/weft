import { beforeAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { crdtId, Pen, PenColor, RmDocument } from '../../packages/rm-format/src/index'
import init, { new_catalogue } from '../../device/target/revisions/weft_revisions.js'
import { Collection, selectedPages, type Host } from './collect'

const id = () => crypto.randomUUID()
const library = 'a'.repeat(32), document = id(), a = id(), b = id(), c = id()
const profile = 'lab-a/tags-v2'
const encode = (v: unknown) => Buffer.from(JSON.stringify(v))
const page = (pageId: string, name = 'Collect') => ({ name, pageId, timestamp: 123 })

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../../device/target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

function catalogue(pages = [a, b, c]) {
    const bytes = new_catalogue(encode({ name: 'Test', parent: '', createdTime: 1, pages: pages.map(id => ({ id })) }))
    const [, doc] = JSON.parse(new TextDecoder().decode(bytes))
    doc.pageTags = [page(c), page(b, 'Collect '), page(a)]
    return doc
}

function ink(tool = Pen.FINELINER_2, thicknessScale = 1, startingLength = 0) {
    const doc = RmDocument.empty(id())
    doc.appendLine({
        kind: 'line', tool, color: PenColor.BLUE, timestamp: crdtId(0, 0), moveId: null,
        thicknessScale, startingLength,
        points: [{ x: 20, y: 100, speed: 0, width: 28, direction: 0, pressure: 158 }],
    }, { authorUuid: id() })
    return doc.serialize()
}

function fixture() {
    let time = 0
    const collect = new Collection(() => time)
    const source = { library, document, revision: 'v1', content: encode(catalogue()) }
    const reads: string[] = []
    const issued: Uint8Array[][] = []
    const first = ink(), third = ink()
    const host: Host = {
        async snapshot() { return source },
        async read(revision, pageId) {
            expect(revision).toBe('v1')
            reads.push(pageId)
            return { ink: pageId === a ? first : third }
        },
        async prepare(pages, ready) {
            return ready(async () => { issued.push(pages); return 'Created' })
        },
    }
    const arm = (build = profile) => collect.observe(build, true, library, document)
    const expire = () => { time += 60_000 }
    arm()
    return { collect, arm, expire, source, host, reads, issued, first, third }
}

const stock = (file: string) => new Uint8Array(readFileSync(new URL('./stock/' + file, import.meta.url)))
const left = 'c9bc3729-0744-4bf9-9ed4-2137204920d7'
const right = '0b739d44-36a3-44be-a25b-d79ee4d871b7'

test('the same selection survived opposite tag orders in two untouched Xochitl saves', async () => {
    for (const [version, order] of [['3.27.1.0', [left, right]], ['3.29.1.0', [right, left]]] as const) {
        const { collect, host, source, reads, issued } = fixture()
        const content = stock(version + '.content')
        expect(JSON.parse(new TextDecoder().decode(content)).pageTags.map((t: { pageId: string }) => t.pageId)).toEqual(order)
        host.snapshot = async () => ({ ...source, content })
        host.read = async (_, id) => {
            reads.push(id)
            return { ink: stock(id + '.rm') }
        }
        const pending = await collect.review(host)
        expect(pending?.positions).toEqual([1, 3])
        expect(reads).toEqual([])
        await pending!.confirm()
        expect(reads).toEqual([left, right])
        expect(issued).toEqual([[stock(left + '.rm'), stock(right + '.rm')]])
    }
})

test('a new author header or any change in the observed stock viewport fails before preparing', async () => {
    const raw = stock(left + '.rm')
    const change = (edit: (doc: RmDocument) => void) => {
        const doc = RmDocument.parse(raw)
        edit(doc)
        return doc.serialize()
    }
    const reject = async (ink: Uint8Array) => {
        const { host, collect } = fixture()
        let prepared = false
        host.read = async () => ({ ink })
        host.prepare = async () => { prepared = true; return 'unexpected' }
        await expect((await collect.review(host))!.confirm()).rejects.toThrow()
        expect(prepared).toBe(false)
    }
    const scene = (doc: RmDocument) => doc.blocks.find(block => block.type === 'sceneInfo')!
    const authors = (doc: RmDocument) => doc.blocks.find(block => block.type === 'authorIds')!
    for (const version of [{ min: 0, current: 0 }, { min: 0, current: 1 }, { min: 1, current: 2 }]) {
        await reject(change(doc => { authors(doc).version = version }))
    }
    await reject(change(doc => { doc.blocks.push(authors(doc)) }))
    await reject(change(doc => { doc.blocks.push(scene(doc)) }))
    await reject(change(doc => { doc.blocks.splice(doc.blocks.indexOf(scene(doc)), 1) }))
    await reject(change(doc => { scene(doc).version = { min: 1, current: 1 } }))
    await reject(change(doc => { scene(doc).backgroundVisible = null }))
    for (const id of [crdtId(0, 123), crdtId(1, 0)]) {
        for (const key of ['currentLayer', 'backgroundVisible', 'rootDocumentVisible'] as const) {
            await reject(change(doc => { Object.assign(scene(doc)[key]!, { timestamp: id }) }))
        }
        await reject(change(doc => { Object.assign(scene(doc).currentLayer, { value: id }) }))
    }
    await reject(change(doc => {
        const row = scene(doc)
        row.rootDocumentVisible = { ...row.rootDocumentVisible!, value: false }
    }))
    await reject(change(doc => { scene(doc).paperSize = [1872, 1404] }))
    await reject(change(doc => { scene(doc).extraData = new Uint8Array() }))
    await reject(change(doc => { authors(doc).extraData = new Uint8Array([0]) }))
    const length = scene(RmDocument.parse(raw)).extraData.length
    expect(length).toBe(111)
    for (let i = 0; i < length; i++) {
        await reject(change(doc => { scene(doc).extraData[i]! ^= 1 }))
    }
})

test('live page order wins over tag and storage order, including disjoint pages', () => {
    const doc = catalogue()
    doc.cPages.pages.reverse()
    expect(selectedPages(encode(doc))).toEqual([{ id: a, position: 1 }, { id: c, position: 3 }])
    delete doc.pageTags
    doc.tags = [page(a)]
    expect(selectedPages(encode(doc))).toEqual([])
    doc.pageTags = [page(a, 'collect'), page(b, 'Collect '), page(c, 'Collect later')]
    expect(selectedPages(encode(doc))).toEqual([])
})

test('invalid, ambiguous and future selections fail before reading ink', () => {
    const doc = catalogue()
    for (const pageTags of [null, {}, [null], [page(id())], [page(a), page(a)], [{ name: 'Collect' }],
        [{ ...page(a), timestamp: -1 }], [{ ...page(a), next: 'unrecognized' }], Array(1025).fill(page(a, 'Other'))])
        expect(() => selectedPages(encode({ ...doc, pageTags }))).toThrow()
    for (const delta of [{ fileType: 'pdf' }, { pageCount: 4 }, { formatVersion: 5 },
        { orientation: 'landscape' }, { cPages: null }])
        expect(() => selectedPages(encode({ ...doc, ...delta }))).toThrow()
    const large = catalogue(Array.from({ length: 17 }, id))
    large.pageTags = large.cPages.pages.map((p: {id: string}) => page(p.id))
    expect(() => selectedPages(encode(large))).toThrow()
    doc.cPages.pages[0].template.value = 'Grid'
    expect(() => selectedPages(encode(doc))).toThrow()
    doc.cPages.pages[0].template.value = 'Blank'
    doc.cPages.pages[0].redir = { value: 0 }
    expect(() => selectedPages(encode(doc))).toThrow()
    for (const bytes of [new Uint8Array(), new Uint8Array((256 << 10) + 1), new Uint8Array([255]), encode('no')])
        expect(() => selectedPages(bytes)).toThrow()
})

test('metadata review reads no page, one explicit confirmation copies only selected bytes', async () => {
    const { collect, host, reads, issued, first, third } = fixture()
    const review = await collect.review(host)
    expect(review?.positions).toEqual([1, 3])
    expect(reads).toEqual([])
    expect(issued).toEqual([])
    expect(await collect.review(host)).toBeUndefined()
    const result = await Promise.allSettled([review!.confirm(), review!.confirm()])
    expect(result.map(r => r.status)).toEqual(['fulfilled', 'rejected'])
    expect(reads).toEqual([a, c])
    expect(issued).toEqual([[first, third]])
    expect(issued[0]![0]).not.toBe(first)
    expect(await collect.review(host)).toBeUndefined()
})

test('locked, unknown, expired and invalid sessions supply no capability', async () => {
    const { host, collect, arm, expire } = fixture()
    host.snapshot = async () => { throw Error('should not be read') }
    for (const args of [[profile, false, library, document], ['3.28', true, library, document],
        [profile, true, 'other', document], [profile, true, library, '../']] as const) {
        collect.observe(args[0], args[1], args[2], args[3])
        expect(await collect.review(host)).toBeUndefined()
    }
    arm()
    expire()
    expect(await collect.review(host)).toBeUndefined()
    expect(await new Collection().review(host)).toBeUndefined()
})

test('old tickets cannot cross an update, rollback, lock or expiry', async () => {
    for (const action of ['unknown', 'revoke', 'same', 'rollback', 'expire']) {
        const { host, collect, arm, expire, reads, issued } = fixture()
        const review = await collect.review(host)
        if (action === 'unknown') arm('lab-new')
        if (action === 'revoke') collect.revoke()
        if (action === 'same') arm()
        if (action === 'rollback') { arm('lab-b/tags-v2'); arm() }
        if (action === 'expire') expire()
        await expect(review!.confirm()).rejects.toThrow()
        expect(reads).toEqual([])
        expect(issued).toEqual([])
        arm('lab-b/tags-v2')
        expect(await (await collect.review(host))!.confirm()).toBe('Created')
    }
})

test('revocation during an outstanding request blocks the old grant only', async () => {
    for (const phase of ['review', 'read', 'prepare', 'last']) {
        const { host, collect, arm, issued } = fixture()
        const rev = () => { collect.revoke(); arm() }
        const original = { ...host }
        let call = 0
        host.snapshot = async () => {
            const result = await original.snapshot()
            call++
            if (phase === 'review' && call === 1 || phase === 'last' && call === 2) rev()
            return result
        }
        if (phase === 'read') host.read = async (...args) => { const data = await original.read(...args); rev(); return data }
        if (phase === 'prepare') host.prepare = async (data, ready) => { await Promise.resolve(); rev(); return original.prepare(data, ready) }
        if (phase === 'review') await expect(collect.review(host)).rejects.toThrow()
        else await expect((await collect.review(host))!.confirm()).rejects.toThrow()
        expect(issued).toEqual([])
        expect(await (await collect.review(original))!.confirm()).toBe('Created')
    }
})

test('even a lock or expiry in the archive callback prevents dispatch', async () => {
    for (const event of ['revoke', 'expire', 'replace']) {
        const { host, collect, issued, expire, arm } = fixture()
        const prepare = host.prepare
        host.prepare = (data, ready) => prepare(data, async issue => {
            await Promise.resolve()
            if (event === 'revoke') collect.revoke()
            if (event === 'expire') expire()
            if (event === 'replace') arm()
            return ready(issue)
        })
        await expect((await collect.review(host))!.confirm()).rejects.toThrow()
        expect(issued).toEqual([])
    }
})

test('unsupported stroke dimensions cannot pass through a byte-identical round trip', async () => {
    for (const bytes of [ink(undefined, 1e100), ink(undefined, -1000), ink(undefined, 0),
        ink(undefined, 1e-100), ink(undefined, 1, -200), ink(undefined, 1, 200)]) {
        const { host, collect, issued } = fixture()
        expect(RmDocument.parse(bytes).serialize()).toEqual(bytes)
        host.read = async () => ({ ink: bytes })
        await expect((await collect.review(host))!.confirm()).rejects.toThrow()
        expect(issued).toEqual([])
    }
})

test('source replacement and changes during preparation never issue a copy', async () => {
    const changed = catalogue()
    changed.pageTags = [page(b), page(c)]
    for (const replacement of [{ document: id() }, { library: 'b'.repeat(32) },
        { revision: 'v2' }, { content: encode(changed) }, { content: encode({ ...catalogue(), changed: true }) }]) {
        const { host, collect, source, issued } = fixture()
        const prepare = host.prepare
        host.prepare = (copies, ready) => prepare(copies, issue => { Object.assign(source, replacement); return ready(issue) })
        await expect((await collect.review(host))!.confirm()).rejects.toThrow()
        expect(issued).toEqual([])
        expect(await collect.review(host)).toBeUndefined()
    }
})

test('partial, unsupported, oversized or changed ink never creates a partial notebook', async () => {
    const future = RmDocument.parse(ink())
    future.blocks[0]!.version.current++
    for (const bad of [{ ink: new Uint8Array() }, { ink: new Uint8Array((2 << 20) + 1) },
        { ink: ink().slice(0, -1) }, { ink: ink(), overlay: new Uint8Array() },
        { ink: future.serialize() }, { ink: ink(Pen.PENCIL_2) }, undefined]) {
        const { host, collect, first, issued } = fixture()
        host.read = async (_, pageId) => {
            if (pageId === a) return { ink: first }
            if (bad) return bad
            throw Error('Offline')
        }
        const review = (await collect.review(host))!
        await expect(review.confirm()).rejects.toThrow()
        await expect(review.confirm()).rejects.toThrow()
        expect(issued).toEqual([])
    }
})

test('unavailable snapshot, read and preparation do not silently retry', async () => {
    for (const phase of ['snapshot', 'read', 'prepare'] as const) {
        const { collect, host, issued } = fixture()
        let calls = 0
        host[phase] = async () => { calls++; throw Error('Offline') }
        if (phase === 'snapshot') await expect(collect.review(host)).rejects.toThrow(/Offline/)
        else await expect((await collect.review(host))!.confirm()).rejects.toThrow(/Offline/)
        expect(await collect.review(host)).toBeUndefined()
        expect(calls).toBe(1)
        expect(issued).toEqual([])
    }
})

test('ambiguous result is not replayed, and a new process starts disarmed', async () => {
    const { collect, host } = fixture()
    let calls = 0
    host.prepare = async (_, ready) => ready(async () => { calls++; throw Error('No reply') })
    const review = (await collect.review(host))!
    await expect(review.confirm()).rejects.toThrow(/No reply/)
    await expect(review.confirm()).rejects.toThrow(/Unavailable/)
    expect(await new Collection().review(host)).toBeUndefined()
    expect(calls).toBe(1)
})
