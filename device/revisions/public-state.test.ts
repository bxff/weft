import { testLabel } from './branch-test-label'
import { beforeAll, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import init, { document_pages, guest_assets, guest_ink } from '../target/revisions/weft_revisions.js'
import { RmDocument, crdtId, Pen, PenColor } from '../../packages/rm-format/src/index'
import { polylineToPoints } from '../../packages/rm-ink/src/points'
import { applyOps } from '../../packages/sync-engine/src/apply-ops'
import type { Frozen } from './branches'
import { publicState, validateIncoming } from './public-state'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

const page = crypto.randomUUID(), previous = crypto.randomUUID(), authorUuid = crypto.randomUUID()
const ink = page + '/ink', overlay = page + '/overlay', asset = crypto.randomUUID()
const file = page + '/' + asset + '.png'
const png = Uint8Array.fromHex('89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc0000003010100c9fe92ef0000000049454e44ae426082')
const secret = 'private-device-filename'
const encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v))
const text = (v: Uint8Array) => new TextDecoder().decode(v)
const content = {
    fileType: 'notebook', formatVersion: 2, pageCount: 2, metadata: secret, tags: [{ name: secret }],
    cPages: { lastOpened: { value: previous }, pages: [
        { id: previous, deleted: { value: 1 }, idx: { value: 'aa' }, template: { value: 'Old' } },
        { id: page, idx: { value: 'ab', timestamp: secret }, template: { value: secret } },
    ] },
}
type Snapshot = Map<string, Uint8Array>
function frozen(data: Snapshot, reads: string[] = []): Frozen {
    return {
        tag: 'tag', pin: 'pin', version: 'v',
        stream: {
            keys: () => Array.from(data.keys()),
            read: async (v: string, key: string) => {
                expect(v).toBe('v')
                reads.push(key)
                return data.get(key)
            },
            fingerprint: (_: string, key: string) => {
                const bytes = data.get(key)
                return bytes && createHash('sha256').update(bytes).digest('hex')
            },
        } as unknown as Frozen['stream'],
    }
}

function source(doc = RmDocument.empty(authorUuid)): Snapshot {
    return new Map([['content', encode(content)], [ink, doc.serialize()]])
}

function photo(doc: RmDocument, id = asset) {
    applyOps(doc, { shapes: [] }, [{
        type: 'insert-image', assetUuid: id, filename: id + '.png',
        vertices: [-200, 300, 0, 0, 200, 300, 1, 0, 200, 600, 1, 1, -200, 600, 0, 1],
    }], { authorUuid })
}

function stroke(doc: RmDocument, parentId?: ReturnType<typeof crdtId>) {
    return doc.appendLine({
        kind: 'line', tool: Pen.MARKER_2, color: PenColor.BLACK, thicknessScale: 2, startingLength: 0,
        timestamp: crdtId(0, 1), moveId: null,
        points: polylineToPoints([{ x: 0, y: 0 }, { x: 10, y: 10 }], { width: 40 }),
    }, { authorUuid, ...parentId && { parentId } })
}

const label = (clock: number) => testLabel(authorUuid, clock)

test('a clean catalogue omits private files, page names, stale templates, publishers and deleted pages', async () => {
    const values = source()
    for (const key of ['document', 'metadata', 'api/pdf', 'api/text', 'origin/point', 'page-' + page + '/name',
        'page-' + previous + '/name', previous + '/ink', page + '/stray.png', 'branch/' + previous]) values.set(key, encode(secret))
    const dsl = { name: secret, orientation: 'portrait', items: [{ type: 'text', text: 'Visible', position: { x: 20, y: 40 } }] }
    const file = [secret, 'template', btoa(JSON.stringify(dsl))]
    const root = encode({ [secret]: file, Old: file, Unused: file })
    const reads: string[] = []
    const output = await publicState(frozen(values, reads), undefined, async () => { reads.push('root/templates'); return root })
    // No canvas in Bun. Never fall back to sending the original source
    // or raw SVG, whose invisible text can still be read.
    expect([...output.keys()].sort()).toEqual([ink, 'content'].sort())
    expect(reads.sort()).toEqual(['content', 'root/templates', ink, overlay].sort())
    expect(document_pages(output.get('content')!)).toEqual([page])
    expect(JSON.parse(text(output.get('content')!)).cPages.pages[0].template.value).toBe('Blank')
    for (const bytes of output.values()) {
        expect(text(bytes)).not.toContain(secret)
        expect(text(bytes)).not.toContain(previous)
    }
})

test('blank paper never requests library templates through malformed values or retired pages', async () => {
    for (const value of ['Blank', '', 123, [secret]]) {
        const data = structuredClone(content)
        Object.assign(data.cPages.pages[1]!.template, { value })
        const output = await publicState(frozen(source().set('content', encode(data))), undefined, async () => {
            throw Error('Unexpected library read')
        })
        expect(output.has('templates')).toBe(false)
        expect(JSON.parse(text(output.get('content')!)).cPages.pages[0].template.value).toBe('Blank')
    }
})

test('materialized page keeps editable strokes and drops private shape history', async () => {
    const doc = RmDocument.empty(authorUuid)
    const mark = stroke(doc), shape = label(mark.itemId.part2)
    const output = await publicState(frozen(source(doc).set(overlay, encode({ shapes: [
        shape, { ...shape, state: 'detached', shapeId: secret, rendered: [], props: { text: secret } },
    ], tombstones: { [secret]: shape.version } }))))
    expect(JSON.parse(text(output.get(overlay)!))).toEqual({ shapes: [shape] })
    const bytes = output.get(ink)!
    expect(guest_ink(bytes)).toEqual(bytes)
    const visible = RmDocument.parse(bytes)
    expect(visible.findLineItem(mark.itemId)?.line?.points).toEqual(mark.line!.points)
    expect(visible.authorTable().get(mark.itemId.part1)).toEqual(authorUuid)
})

test('only a frozen preview may substitute recovered ink and no live shapes may refer to old placements', async () => {
    const doc = RmDocument.empty(authorUuid)
    const mark = stroke(doc), shape = label(mark.itemId.part2)
    const picture = guest_ink(doc.serialize())
    const data = source().set(ink, encode(secret))
    const selected = frozen(data)
    const calls: string[][] = []
    Object.assign(selected.stream, { log: { preview_ink: (...args: string[]) => { calls.push(args); return picture } } })
    await expect(publicState(selected)).rejects.toMatchObject({ sharing: 'ink' })
    expect(calls).toEqual([])
    data.set(overlay, encode({ shapes: [{ ...shape, state: 'detached', shapeId: secret, rendered: [] }] }))
    const output = await publicState(selected, undefined, undefined, true)
    expect(calls).toEqual([['v', ink]])
    expect(output.has(overlay)).toBe(false)
    expect(output.get(ink)).toEqual(picture)
    data.set(overlay, encode({ shapes: [shape] }))
    await expect(publicState(selected, undefined, undefined, true)).rejects.toMatchObject({ sharing: 'recovered' })
})

test('only live image registrations survive the page projection, never detached payloads or filenames', async () => {
    const doc = RmDocument.empty(authorUuid)
    const removed = crypto.randomUUID()
    photo(doc, removed)
    const item = doc.blocks.find(b => b.type === 'sceneImageItem')!
    expect(doc.tombstone(item.itemId)).toBe(true)
    photo(doc)
    const layer = doc.createLayer(secret, { authorUuid })
    stroke(doc, layer)
    const membership = doc.blocks.findLast(b => b.type === 'sceneGroupItem')!
    membership.nodeId = null
    membership.deletedLength = 1
    const data = source(doc).set(file, png).set(page + '/' + removed + '.png', encode(secret))
    const projected = await publicState(frozen(data))
    expect([...projected.keys()].sort()).toEqual(['content', ink, file].sort())
    const bytes = projected.get(ink)!
    expect(text(bytes)).not.toContain(removed)
    expect(text(bytes)).not.toContain(secret)
    expect(guest_assets(bytes)).toEqual([asset + '.png'])
    expect(RmDocument.parse(bytes).layers()).toHaveLength(1)
    expect(guest_ink(bytes)).toEqual(bytes)
})

test('ambiguous PDF mappings, ePubs, unsafe native pages and missing active photos fail closed', async () => {
    for (const fileType of ['pdf', 'epub']) {
        const data = source().set('content', encode({ ...content, fileType, originalPageCount: 2 }))
        await expect(publicState(frozen(data))).rejects.toMatchObject({ sharing: 'source' })
    }
    const doc = RmDocument.empty(authorUuid)
    doc.setLayerVisible(doc.layers()[0]!.nodeId, false, { authorUuid })
    await expect(publicState(frozen(source(doc)))).rejects.toMatchObject({ sharing: 'ink' })
    const live = RmDocument.empty(authorUuid)
    photo(live)
    await expect(publicState(frozen(source(live)))).rejects.toMatchObject({ sharing: 'image' })
    const raw = source().set(ink, encode(secret))
    await expect(publicState(frozen(raw))).rejects.toMatchObject({ sharing: 'ink' })
})

test('an editable embed strips layer labels, preserves marks, and refuses hidden layers and cropped originals', async () => {
    const focus = { id: page, number: 1, total: 1, only: true, embed: 'edit' as const }
    const embed = (doc: RmDocument) => {
        const data = source(doc).set('content', encode({
            ...content, cPages: { pages: [{ id: page, idx: { value: 'ab' }, template: { value: 'Blank' } }] },
        })).set(file, png)
        return publicState(frozen(data), undefined, undefined, false, focus)
    }
    const doc = RmDocument.empty(authorUuid)
    const layer = doc.createLayer(secret, { authorUuid })
    const mark = stroke(doc, layer)
    const result = await embed(doc)
    expect([...result.keys()].sort()).toEqual(['content', ink].sort())
    for (const bytes of result.values()) expect(text(bytes)).not.toContain(secret)
    const visible = RmDocument.parse(result.get(ink)!)
    expect(visible.authorTable().get(mark.itemId.part1)).toBe(authorUuid)
    expect(visible.blocks.some(b => b.type === 'sceneLineItem' && b.itemId.part2 === mark.itemId.part2)).toBeTrue()
    doc.setLayerVisible(layer, false, { authorUuid })
    await expect(embed(doc)).rejects.toMatchObject({ sharing: 'ink' })
    const cropped = RmDocument.empty(authorUuid)
    photo(cropped)
    const image = cropped.blocks.find(b => b.type === 'sceneImageItem')!.image!
    image.vertices[2] = image.vertices[14] = 0.25
    await expect(embed(cropped)).rejects.toMatchObject({ sharing: 'crop' })
})

test('a shared editor can add real native marks, valid images and a linked editable label', async () => {
    const shared = await publicState(frozen(source()))
    const doc = RmDocument.parse(shared.get(ink)!)
    const shape = label(stroke(doc).itemId.part2)
    photo(doc)
    const update = new Map(shared).set(ink, doc.serialize()).set(file, png).set(overlay, encode({ shapes: [shape] }))
    await validateIncoming(frozen(update), frozen(shared))
    await validateIncoming(frozen(update), frozen(update))
    const replacement = new Map(update).set(file, encode('replacement'))
    await expect(validateIncoming(frozen(replacement), frozen(update))).rejects.toMatchObject({ sharing: 'edit' })
    for (const bad of [encode('invalid'), new Uint8Array(20 * 1024 * 1024 + 1)]) {
        await expect(validateIncoming(frozen(new Map(update).set(file, bad)), frozen(shared))).rejects.toMatchObject({ sharing: 'image' })
    }
})

test('no catalogue writes, unrelated assets, page escapes, forged bindings or external resources', async () => {
    const doc = RmDocument.empty(authorUuid)
    const shape = label(stroke(doc).itemId.part2)
    const shared = await publicState(frozen(source(doc)))
    for (const key of ['document', 'metadata', 'content', 'templates', 'pdf', 'page-' + page + '/name',
        previous + '/ink', page + '/nested/ink', page + '/../image.png', file, page + '/ink/']) {
        const result = new Map(shared).set(key, encode(secret))
        await expect(validateIncoming(frozen(result), frozen(shared))).rejects.toMatchObject({ sharing: 'edit' })
    }
    const erased = new Map(shared)
    erased.delete(ink)
    await expect(validateIncoming(frozen(erased), frozen(shared))).rejects.toMatchObject({ sharing: 'edit' })
    const props = shape.props
    for (const changed of [label(9000), { ...shape, owner: secret }, { ...shape, parentId: 'shape:missing' },
        { ...shape, props: { ...props, url: 'https://example.invalid/' } },
        { ...shape, props: { ...props, richText: { type: 'doc', content: [{ type: 'image' }] } } },
        { ...shape, props: { ...props, richText: { type: 'doc', content: [{ type: 'text', text: 'a', marks: [{ type: 'link' }] }] } } },
    ]) {
        const result = new Map(shared).set(overlay, encode({ shapes: [changed] }))
        await expect(validateIncoming(frozen(result), frozen(shared))).rejects.toMatchObject({ sharing: 'shape' })
    }
})

test('a page-only preview never reads the other sheet or its private attachments', async () => {
    const values = source()
    const extra = crypto.randomUUID()
    const attachment = extra + '/' + crypto.randomUUID() + '.png'
    const pages = [{ id: extra, idx: {value:'aa'}, template:{value:secret} },
        { id: page, idx: {value:'ab'}, template:{value:'Blank'} }]
    values.set('content', encode({ ...content, cPages: { pages } }))
    values.set(extra + '/ink', encode(secret))
    values.set(extra + '/overlay', encode(secret))
    values.set(attachment, png)
    const reads: string[] = []
    const focus = { id: page, number: 2, total: 2, only: true }
    const output = await publicState(frozen(values, reads), undefined, async () => {
        throw Error('Read an unrelated template')
    }, true, focus)
    expect(document_pages(output.get('content')!)).toEqual([page])
    expect([...output.keys()].sort()).toEqual([ink, 'content'].sort())
    expect(reads.some(key => key.includes(extra))).toBeFalse()
    expect(text(output.get('content')!)).not.toContain(extra)
    await expect(publicState(frozen(values), undefined, undefined, false, focus)).rejects.toThrow()
    for (const invalid of [{...focus, id:previous}, {...focus, number:1}, {...focus, number:0}, {...focus, total:3}])
        await expect(publicState(frozen(values), undefined, undefined, true, invalid)).rejects.toThrow()
})

test('a blank inserted sheet can be published without reading or attaching the original PDF', async () => {
    const other = crypto.randomUUID()
    const values = new Map([
        ['content', encode({ ...content, fileType:'pdf', originalPageCount:1, cPages: { pages:[
            {id:other, idx:{value:'aa'}, redir:{value:0}}, {id:page, idx:{value:'ab'}, redir:{value:-1}},
        ] } })],
        ['pdf', encode(secret)],
    ])
    const reads: string[] = []
    const output = await publicState(frozen(values, reads), undefined, undefined, true, { id: page, number: 2, total: 2, only: true })
    expect(document_pages(output.get('content')!)).toEqual([page])
    expect(JSON.parse(text(output.get('content')!)).fileType).toBe('notebook')
    expect([...output.keys()].sort()).toEqual([ink,'content'].sort())
    expect(reads.includes('pdf')).toBeFalse()
    expect(guest_assets(output.get(ink)!)).toHaveLength(0)
})

const sampleSheet = { width: 10, height: 10, pixelsWide: 20, pixelsHigh: 20, jpeg: Uint8Array.of(255, 216, 255, 217) }

test('a live embed verifies the original grant and page before reading another sheet', async () => {
    const pages = [previous, page].map((id, i) => ({ id, idx: { value: i ? 'ab' : 'aa' } }))
    const data = source().set('content', encode({ ...content, cPages: { pages } }))
    data.set(previous + '/ink', RmDocument.empty(crypto.randomUUID()).serialize())
    const reads: string[] = []
    const owner = frozen(data, reads)
    Object.assign(owner.stream, { log: { revision_key: (s: string) => createHash('sha256').update(s).digest('hex') } })
    const audience = (files: Snapshot, scope = 'first') => {
        const target = frozen(files)
        Object.assign(target.stream, { scope, connection: { shared: true }, log: { count: () => files.size ? 1 : 0 } })
        return target
    }
    const focus = { id: page, number: 2, total: 2, only: true, embed: 'live' as const }
    const print = async () => sampleSheet
    const published = await publicState(owner, audience(new Map()), undefined, false, focus, print)
    const same = await publicState(owner, audience(published), undefined, false, focus, print)
    expect(same).toEqual(published)
    reads.length = 0
    for (const selected of [undefined, { ...focus, id: previous, number: 1 }, { ...focus, only: false }]) {
        await expect(publicState(owner, audience(published), undefined, false, selected, print))
            .rejects.toMatchObject({ sharing: 'catalogue' })
    }
    await expect(publicState(owner, audience(published, 'other'), undefined, false, focus, print))
        .rejects.toMatchObject({ sharing: 'catalogue' })
    expect(reads).toEqual([])
})

test('an embed prints only the chosen page and discards all source files and identities', async () => {
    const doc = RmDocument.empty(authorUuid)
    photo(doc)
    const shape = label(stroke(doc).itemId.part2)
    const values = source(doc).set(file, png).set(overlay, encode({ shapes: [shape] }))
    const pages = [previous, page].map((id, i) => ({ id, idx: { value: i ? 'ab' : 'aa' }, template: { value: 'Blank' } }))
    values.set('content', encode({ ...content, cPages: { pages } }))
    values.set(previous + '/ink', encode(secret))
    values.set('page-' + page + '/name', encode(secret))
    const reads: string[] = []
    const focus = { id: page, number: 2, total: 2, only: true, embed: 'snapshot' as const }
    const output = await publicState(frozen(values, reads), undefined, undefined, true, focus, async (ink, read) => {
        expect(guest_assets(ink)).toEqual([asset + '.png'])
        expect(await read(asset + '.png')).toEqual(png)
        expect(await read('../' + previous + '/ink')).toBeUndefined()
        return sampleSheet
    })
    expect(reads.sort()).toEqual(['content', ink, overlay, file].sort())
    expect([...output.keys()].sort()).toEqual(['content', 'pdf'])
    expect(text(output.get('pdf')!)).toContain('/Count 1')
    const catalogue = output.get('content')!
    expect(document_pages(catalogue)).toHaveLength(1)
    expect(JSON.parse(text(catalogue))).toMatchObject({ fileType: 'pdf', weftEmbed: 'snapshot', weftScope: 'page' })
    for (const value of [page, previous, secret, authorUuid, asset, shape.shapeId])
        expect(text(catalogue)).not.toContain(value)
    const print = async () => { throw Error('No canvas') }
    await expect(publicState(frozen(values), undefined, undefined, true, focus, print)).rejects.toMatchObject({ sharing: 'embed' })
    await expect(publicState(frozen(values), undefined, undefined, true, { ...focus, only: false }, print)).rejects.toMatchObject({ sharing: 'ink' })
    await expect(publicState(frozen(values), undefined, undefined, false, focus, print)).rejects.toMatchObject({ sharing: 'source' })
})

test('a stale selection, unavailable paper or missing photo stops embedding before printing', async () => {
    const doc = RmDocument.empty(authorUuid)
    photo(doc)
    const values = source(doc)
    let printed = false
    const focus = { id: page, number: 1, total: 1, only: true, embed: 'snapshot' as const }
    const print = async () => {
        printed = true
        return sampleSheet
    }
    function paper(fileType: string, template: string) {
        values.set('content', encode({ ...content, fileType, cPages: { pages: [
            { id: page, idx: { value: 'aa' }, template: { value: template } },
        ] } }))
    }
    paper('notebook', 'Blank')
    await expect(publicState(frozen(values), undefined, undefined, true, { ...focus, id: previous }, print))
        .rejects.toMatchObject({ sharing: 'catalogue' })
    await expect(publicState(frozen(values), undefined, undefined, true, focus, print)).rejects.toMatchObject({ sharing: 'image' })
    values.set(file, png)
    for (const kind of ['notebook', 'pdf', 'epub']) {
        paper(kind, kind === 'notebook' ? 'Missing template' : 'Blank')
        await expect(publicState(frozen(values), undefined, undefined, true, focus, print)).rejects.toMatchObject({ sharing: 'embed' })
    }
    expect(printed).toBeFalse()
})

test('printing never reveals a transparent label or the children of a transparent group', async () => {
    const doc = RmDocument.empty(authorUuid)
    const shape = label(stroke(doc).itemId.part2)
    const values = source(doc)
    values.set('content', encode({ ...content, cPages: { pages: [
        { id: page, idx: { value: 'aa' }, template: { value: 'Blank' } },
    ] } }))
    const focus = { id: page, number: 1, total: 1, only: true }
    let prints = 0
    const print = async () => { prints++; return sampleSheet }
    for (const opacity of [0, 0.5]) {
        const parent = { ...shape, kind: 'group', props: {}, shapeId: 'shape:group', rendered: [], opacity }
        for (const shapes of [[{ ...shape, opacity }], [parent, { ...shape, parentId: parent.shapeId }]]) {
            values.set(overlay, encode({ shapes }))
            const normal = await publicState(frozen(values), undefined, undefined, true, focus)
            expect(JSON.parse(text(normal.get(overlay)!))).toEqual({ shapes })
            await expect(publicState(frozen(values), undefined, undefined, true, { ...focus, embed: 'snapshot' }, print))
                .rejects.toMatchObject({ sharing: 'opacity' })
        }
    }
    expect(prints).toBe(0)
    values.set(overlay, encode({ shapes: [{ ...shape, opacity: 1 }] }))
    await publicState(frozen(values), undefined, undefined, true, { ...focus, embed: 'snapshot' }, print)
    expect(prints).toBe(1)
})

test('an EPUB archive behind a PDF catalogue blocks publication before fetching paper', async () => {
    const reads: string[] = []
    const data = source().set('content', encode({
        ...content, fileType: 'pdf', originalPageCount: 1,
        cPages: { pages: [{ id: page, idx: { value: 'ab' }, redir: { value: 0 } }] },
    })).set('pdf', encode('paper')).set('epub', encode('orphaned archive'))
    await expect(publicState(frozen(data, reads))).rejects.toMatchObject({ sharing: 'source' })
    expect(reads).toEqual(['content'])
})
