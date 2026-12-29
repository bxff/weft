import { beforeAll, expect, test } from 'bun:test'
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import init from '../../../device/target/revisions/weft_revisions.js'
import { catalogue, libraries, readAsset, readPaper } from '../src/mac-library'
import { index as writeIndex } from './mac-index'

beforeAll(async () => {
    const bytes = await readFile(new URL('../../../device/target/revisions/weft_revisions_bg.wasm', import.meta.url))
    await init({ module_or_path: bytes })
})

const id = (i: number) => '11111111-2222-4333-8444-' + String(i).padStart(12, '0')
const doc = id(1), page = id(2), other = id(3), folder = id(4)
const meta = doc + '.metadata', content = doc + '.content', pdf = doc + '.pdf'
const data = doc + '.pagedata', ink = doc + '/' + page + '.rm'
const paper = Buffer.from('%PDF-1.4\n% Synthetic test\n%%EOF')
const native = Buffer.from('native bytes')
const book = { fileType: 'pdf', formatVersion: 1, pages: [page, other], redirectionPageMap: [0, -1] }
const describe = (visibleName: string, parent = '', type = 'DocumentType') =>
    JSON.stringify({ type, visibleName, parent, lastModified: '1234' })

async function fixture(run: (root: string, home: string) => Promise<void>) {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'weft-mac-library-')))
    const root = join(home, 'Library/Containers/com.remarkable.desktop/Data/Library/Application Support/remarkable/desktop')
    try {
        await mkdir(join(root, doc), { recursive: true })
        await writeFile(join(root, meta), describe('Trial'))
        await writeFile(join(root, content), JSON.stringify(book))
        await writeFile(join(root, pdf), paper)
        await writeFile(join(root, data), 'Blank\nLines\n')
        await writeFile(join(root, ink), native)
        await run(root, home)
    } finally { await rm(home, { recursive: true, force: true }) }
}

const index = (root: string, names = [meta, content, pdf, data, ink]) => writeIndex(root, names)

test('discover only account libraries in the sandbox, in deterministic order', () => fixture(async (root, home) => {
    const account = join(root, '../account')
    for (const name of ['account', 'templates', 'empty']) {
        const base = join(root, '..', name)
        await mkdir(base)
        if (name !== 'empty') await writeFile(join(base, meta), describe(name))
    }
    await symlink(root, join(root, '../alias'))
    expect(await libraries(home)).toEqual([account, root])
    expect(await libraries(account)).toEqual([])
    if (process.platform === 'darwin') expect(await libraries(home.replace(/^\/private\//, '/'))).toEqual([account, root])
}))

test('catalogue and direct reads respect ancestry, tombstones, cycles and unreadable entries', () => fixture(async root => {
    const dir = (i: number, parent: string) => writeFile(join(root, id(i) + '.metadata'), describe('Folder', parent, 'CollectionType'))
    await dir(4, '')
    await writeFile(join(root, meta), describe('Book', folder))
    await dir(5, 'trash')
    await dir(6, id(5))
    await dir(7, id(8))
    await dir(8, id(7))
    await dir(9, id(42))
    await dir(10, doc)
    await writeFile(join(root, id(11) + '.metadata'), '{')
    await writeFile(join(root, id(12) + '.metadata'), describe('Offline'))
    await writeFile(join(root, id(13) + '.metadata'), describe('E-book'))
    await writeFile(join(root, id(13) + '.content'), JSON.stringify({ fileType: 'epub' }))
    const list = await catalogue(root)
    expect(list.find(item => item.id === doc)).toEqual({ id: doc, name: 'Book', modified: 1234, kind: 'pdf', parent: folder })
    expect(list.map(item => item.kind).sort()).toEqual(['epub', 'folder', 'notebook', 'pdf'])
    await expect(readPaper(root, id(12))).rejects.toThrow(/downloaded/)
    for (const ext of ['.tombstone', '.cloudarchive']) {
        const path = join(root, folder + ext)
        await writeFile(path, '')
        expect((await catalogue(root)).some(item => item.id === doc)).toBe(false)
        await expect(readAsset(root, doc, page, 'pdf')).rejects.toThrow()
        await unlink(path)
    }
    await dir(4, id(5))
    expect((await catalogue(root)).some(item => item.id === doc)).toBe(false)
    await expect(readPaper(root, doc, page)).rejects.toThrow()
    await dir(4, id(7))
    await expect(readPaper(root, doc, page)).rejects.toThrow()
}))

test('bind receipts and revisions to the selected book and page only', () => fixture(async root => {
    const unverified = await readPaper(root, doc, page)
    expect(unverified.indexed).toBe(false)
    const tree = await index(root)
    const listing = await readPaper(root, doc)
    expect(listing.ink.length).toBe(0)
    expect(JSON.parse(listing.content.toString())).toEqual(book)
    const first = await readPaper(root, doc, page)
    expect(first.ink).toEqual(native)
    expect(first.indexed).toBe(true)
    expect(first.revision).toBe(unverified.revision)
    expect(first.hasPdf).toBe(true)
    expect(first.template).toBe('Blank')
    const blank = await readPaper(root, doc, other)
    expect(blank.ink.length).toBe(0)
    expect(blank.indexed).toBe(true)
    expect(blank.revision).not.toBe(first.revision)
    expect(blank.template).toBe('Lines')
    expect(await readAsset(root, doc, page, 'pdf')).toEqual(paper)
    expect(await readFile(join(root, '.tree'))).toEqual(tree)
    const sibling = id(7) + '.metadata'
    await writeFile(join(root, sibling), describe('Unrelated'))
    await index(root, [sibling, meta, content, pdf, data, ink])
    expect((await readPaper(root, doc, page)).revision).toEqual(first.revision)
    await writeFile(join(root, ink), 'other bytes!')
    const edited = await readPaper(root, doc, page)
    expect(edited.revision).not.toEqual(first.revision)
    expect(edited.indexed).toBe(false)
    await index(root)
    expect((await readPaper(root, doc, page)).indexed).toBe(true)
    await unlink(join(root, ink))
    await expect(readPaper(root, doc, page)).rejects.toThrow(/downloaded/)
}))

test('a v8 index can mix row types 3 and 4 on one PDF', () => fixture(async root => {
    const tree = await index(root)
    const base = await readPaper(root, doc, page)
    for (const n of [meta, content, ink]) tree.writeUInt32BE(4, tree.indexOf(n) - 8)
    await writeFile(join(root, '.tree'), tree)
    const checked = await readPaper(root, doc, page)
    expect(checked.indexed).toBe(true)
    expect(checked.revision).toBe(base.revision)
    tree.writeUInt32BE(5, tree.indexOf(ink) - 8)
    await writeFile(join(root, '.tree'), tree)
    expect((await readPaper(root, doc, page)).indexed).toBe(false)
}))

test('v8 hashes, sizes and modification times must match, including optional paper', () => fixture(async root => {
    const tree = await index(root)
    for (const name of [meta, content, pdf, data, ink]) {
        for (const field of [4, 36, 55, 63]) {
            const bytes = Buffer.from(tree)
            const at = bytes.indexOf(name) + name.length + field
            bytes[at] = bytes[at]! ^ 1
            await writeFile(join(root, '.tree'), bytes)
            expect((await readPaper(root, doc, page)).indexed).toBe(false)
        }
    }
    await writeFile(join(root, '.tree'), Buffer.concat([tree, tree]))
    expect((await readPaper(root, doc, page)).indexed).toBe(false)
    await writeFile(join(root, '.tree'), tree)
    await unlink(join(root, data))
    expect((await readPaper(root, doc, page)).indexed).toBe(false)
    await index(root, [meta, content, pdf, ink])
    expect((await readPaper(root, doc, page)).indexed).toBe(true)
    const path = join(root, pdf)
    const stamp = new Date(1700000000000)
    await utimes(path, stamp, stamp)
    await index(root, [meta, content, pdf, ink])
    const before = await readPaper(root, doc, page)
    await writeFile(path, Buffer.alloc(paper.length, 120))
    await utimes(path, stamp, stamp)
    const after = await readPaper(root, doc, page)
    expect(after.indexed).toBe(false)
    expect(after.revision).not.toBe(before.revision)
    await unlink(path)
    expect((await readPaper(root, doc, page)).hasPdf).toBe(false)
    expect((await readPaper(root, doc, page)).indexed).toBe(false)
}))

test('limit photos to named files in active pages, including after layout changes', () => fixture(async root => {
    const image = 'photo_1-2.png'
    const photos = join(root, doc, page)
    const payload = Buffer.from('synthetic asset')
    await mkdir(photos)
    await writeFile(join(photos, image), payload)
    await writeFile(join(root, content), JSON.stringify({ formatVersion: 2, fileType: 'notebook',
        cPages: { pages: [{ id: page, idx: { value: 'bb' }, template: { value: 'Dots' } },
            { id: other, idx: { value: 'aa' } }] } }))
    expect((await readPaper(root, doc, page)).template).toBe('Dots')
    expect((await readPaper(root, doc, other)).template).toBe('Blank')
    expect(await readAsset(root, doc, page, image)).toEqual(payload)
    for (const name of ['../photo.png', 'x/y.png', '/photo.png', 'a.jpg\0', 'photo.gif', '.metadata', 'pdf']) {
        await expect(readAsset(root, doc, page, name)).rejects.toThrow()
    }
    await expect(readAsset(root, doc, other, image)).rejects.toThrow()
    await expect(readPaper(root, '../' + doc, page)).rejects.toThrow()
    await expect(readPaper(root, doc, '../' + page)).rejects.toThrow()
    await writeFile(join(root, content), JSON.stringify({ formatVersion: 2, fileType: 'notebook',
        cPages: { pages: [{ id: page, deleted: { value: 1 } }, { id: other, idx: { value: 'aa' } }] } }))
    await expect(readAsset(root, doc, page, image)).rejects.toThrow()
    await expect(readPaper(root, doc, page)).rejects.toThrow()
}))

test('never read linked files or escape through linked directories', () => fixture(async (root, home) => {
    const outside = join(home, 'outside')
    await rename(join(root, doc), outside)
    await symlink(outside, join(root, doc))
    await expect(readPaper(root, doc, page)).rejects.toThrow()
    await unlink(join(root, doc))
    await rename(outside, join(root, doc))
    await symlink(root, outside)
    await expect(readPaper(outside, doc, page)).rejects.toThrow()
    await symlink(home, join(root, doc, page))
    await expect(readAsset(root, doc, page, 'asset.jpg')).rejects.toThrow()
    await link(join(root, pdf), join(home, 'copy'))
    await expect(readAsset(root, doc, page, 'pdf')).rejects.toThrow()
    await expect(readPaper(root, doc, page)).rejects.toThrow()
    await unlink(join(home, 'copy'))
    await symlink(join(root, pdf), join(root, '.tree'))
    await expect(readPaper(root, doc, page)).rejects.toThrow()
    await link(join(root, meta), join(home, 'other'))
    expect(await catalogue(root)).toEqual([])
}))

test('refuse locks, pending changes and oversized input without opening them', () => fixture(async root => {
    for (const name of [doc + '.lock', content + '.remote', ink + '.remote', meta + '.remote']) {
        const path = join(root, name)
        await writeFile(path, 'other writer')
        await expect(readPaper(root, doc, page)).rejects.toThrow(/busy/)
        expect(await readFile(path, 'utf8')).toBe('other writer')
        await unlink(path)
    }
    await truncate(join(root, ink), 65 * 1024 * 1024)
    await expect(readPaper(root, doc, page)).rejects.toThrow(/size limit/)
}))

test('a newer catalogue entry cannot hide an incomplete, busy or corrupt index', () => fixture(async root => {
    const stamp = new Date(1700000000000)
    await utimes(join(root, meta), stamp, stamp)
    const tree = await index(root)
    await writeFile(join(root, meta), describe('Renamed'))
    expect(await readPaper(root, doc, page)).toMatchObject({ indexed: false, newerDetails: true })
    for (const [name, field] of [
        [meta, 36], [meta, 47], [content, 4], [pdf, 4], [data, 4], [ink, 4], [ink, 55], [ink, 63],
    ] as const) {
        const bad = Buffer.from(tree)
        const pos = bad.indexOf(name) + name.length + field
        bad[pos] = bad[pos]! ^ 1
        await writeFile(join(root, '.tree'), bad)
        expect((await readPaper(root, doc, page)).newerDetails).toBeUndefined()
    }
    const pending = Buffer.from(tree)
    pending.writeUInt32BE(2, pending.indexOf(ink) + ink.length + 44)
    await writeFile(join(root, '.tree'), pending)
    expect((await readPaper(root, doc, page)).newerDetails).toBeUndefined()
    await index(root, [content, pdf, data, ink])
    expect((await readPaper(root, doc, page)).newerDetails).toBeUndefined()
}))

test('mtime alone invalidates the receipt, while the book inputs identify a draft', () => fixture(async root => {
    await index(root)
    const first = await readPaper(root, doc, page)
    const stamp = new Date(1700000000000)
    await utimes(join(root, ink), stamp, stamp)
    const touched = await readPaper(root, doc, page)
    expect(touched.revision).toBe(first.revision)
    expect(touched.indexed).toBe(false)
    await index(root)
    expect((await readPaper(root, doc, page)).indexed).toBe(true)
    let revision = first.revision
    for (const [key, text] of [
        [meta, describe('Renamed')],
        [content, JSON.stringify({ ...book, redirectionPageMap: [-1, 0] })],
        [data, 'Dots\nLines\n'],
    ] as const) {
        await writeFile(join(root, key), text)
        const next = await readPaper(root, doc, page)
        expect(next.indexed).toBe(false)
        expect(next.revision).not.toBe(revision)
        revision = next.revision
        await index(root)
    }
}))

test('a sparse notebook can start without an ink directory, but needs a current content record', () => fixture(async root => {
    await unlink(join(root, pdf))
    await rm(join(root, doc), { recursive: true })
    await writeFile(join(root, content), JSON.stringify({ ...book, fileType: 'notebook', redirectionPageMap: [-1, -1] }))
    await index(root, [meta, data])
    expect((await readPaper(root, doc, page)).indexed).toBe(false)
    const good = await index(root, [meta, data, content])
    const blank = await readPaper(root, doc, page)
    expect(blank.indexed).toBe(true)
    expect(blank.ink.length).toBe(0)
    expect(blank.hasPdf).toBe(false)
    await mkdir(join(root, doc))
    expect((await readPaper(root, doc, page)).revision).toEqual(blank.revision)
    good.writeUInt32BE(9, 16)
    await writeFile(join(root, '.tree'), good)
    expect((await readPaper(root, doc, page)).indexed).toBe(false)
}))

test('a first drawing needs its own receipt even on a freshly downloaded PDF', () => fixture(async root => {
    await rm(join(root, doc), { recursive: true })
    await index(root, [meta, content, pdf, data])
    const blank = await readPaper(root, doc, page)
    expect(blank.indexed).toBe(true)
    expect(blank.ink.length).toBe(0)
    await mkdir(join(root, doc))
    expect((await readPaper(root, doc, page)).revision).toBe(blank.revision)
    await writeFile(join(root, ink), native)
    const sent = await readPaper(root, doc, page)
    expect(sent.indexed).toBe(false)
    expect(sent.revision).not.toBe(blank.revision)

    const tree = await index(root)
    for (const name of [ink, content]) tree.writeUInt32BE(4, tree.indexOf(name) - 8)
    const stale = Buffer.from(tree)
    stale.write(doc + '/' + other + '.rm', tree.indexOf(ink))
    await writeFile(join(root, '.tree'), stale)
    expect((await readPaper(root, doc, page)).indexed).toBe(false)
    await writeFile(join(root, '.tree'), tree)
    const current = await readPaper(root, doc, page)
    expect(current.indexed).toBe(true)
    expect(current.revision).toBe(sent.revision)
    await writeFile(join(root, meta), describe('Renamed'))
    expect((await readPaper(root, doc, page)).indexed).toBe(false)
    await index(root)
    expect((await readPaper(root, doc, page)).indexed).toBe(true)
}))

test('the same IDs in different accounts never share visibility, paper or receipts', () => fixture(async (root, home) => {
    const second = join(root, '../other-account')
    await mkdir(join(second, doc), { recursive: true })
    for (const file of [content, pdf, data, ink]) await writeFile(join(second, file), await readFile(join(root, file)))
    await writeFile(join(second, meta), describe('Other', folder))
    await writeFile(join(second, folder + '.metadata'), describe('Outer', '', 'CollectionType'))
    await index(root)
    expect(await libraries(home)).toEqual([root, second])
    const primary = await readPaper(root, doc, page)
    expect(primary.indexed).toBe(true)
    expect((await readPaper(second, doc, page)).indexed).toBe(false)
    await index(second)
    const secondary = await readPaper(second, doc, page)
    expect(secondary.indexed).toBe(true)
    expect(secondary.revision).not.toBe(primary.revision)
    await writeFile(join(second, folder + '.metadata'), describe('Outer', 'trash', 'CollectionType'))
    expect(await catalogue(second)).toEqual([])
    await expect(readPaper(second, doc)).rejects.toThrow()
    await expect(readPaper(second, doc, page)).rejects.toThrow()
    await expect(readAsset(second, doc, page, 'pdf')).rejects.toThrow()
    expect(await readPaper(root, doc, page)).toEqual(primary)
}))

test('truncating the last receipt cannot turn missing ink into an indexed blank page', () => fixture(async root => {
    const tree = await index(root)
    await unlink(join(root, ink))
    for (const partial of [0, 1, 7, 8, 20, 8 + ink.length - 1]) {
        const end = tree.indexOf(ink) - 8 + partial
        await writeFile(join(root, '.tree'), tree.subarray(0, end))
        expect((await readPaper(root, doc, page)).indexed).toBe(false)
    }
}))

// The desktop puts an opaque preamble and a one-byte root entry before
// files and folders. Its word at offset 20 is not a file count.
function desktopTree(flat: Buffer, offset = 110) {
    const header = Buffer.alloc(offset)
    flat.copy(header, 0, 0, 20)
    header.writeUInt32BE(418, 20)
    if (offset !== 110) {
        // A pair of small numbers in the preamble can look like a root tag.
        header.writeUInt32BE(4, 24)
        header.writeUInt32BE(1, 28)
    }
    function entry(name: string) {
        const row = Buffer.alloc(72 + name.length)
        row.writeUInt32BE(4)
        row.writeUInt32BE(name.length, 4)
        row.write(name, 8)
        row.writeUInt32BE(32, 8 + name.length)
        return row
    }
    return Buffer.concat([header, entry('/'), entry(doc), flat.subarray(24)])
}

test('desktop framing supports variable preambles, folders and mixed file states', () => fixture(async root => {
    const flat = await index(root)
    const base = await readPaper(root, doc, page)
    for (const name of [meta, content, ink]) flat.writeUInt32BE(4, flat.indexOf(name) - 8)
    for (const offset of [110, 149]) {
        const tree = desktopTree(flat, offset)
        await writeFile(join(root, '.tree'), tree)
        expect(await readPaper(root, doc, page)).toEqual(base)
        expect((await readPaper(root, doc, other)).indexed).toBe(true)
        const damaged = Buffer.from(tree)
        damaged.writeUInt32BE(0xffffffff, damaged.indexOf(meta) - 4)
        for (const broken of [
            damaged, tree.subarray(0, -1), Buffer.concat([tree, Buffer.from([0])]),
            Buffer.concat([tree, flat.subarray(flat.indexOf(ink) - 8)]),
            Buffer.concat([flat.subarray(0, 24), flat.subarray(flat.indexOf(ink) - 8), tree.subarray(20)]),
        ]) {
            await writeFile(join(root, '.tree'), broken)
            expect((await readPaper(root, doc, page)).indexed).toBe(false)
        }
    }
}))

test('a differently cased duplicate page path cannot supply an unambiguous receipt', () => fixture(async root => {
    const selected = 'abcdef00' + page.slice(8)
    const path = doc + '/' + selected + '.rm'
    await writeFile(join(root, content), JSON.stringify({ ...book, pages: [selected, other] }))
    await rename(join(root, ink), join(root, path))
    const flat = await index(root, [meta, content, pdf, data, path])
    const duplicate = Buffer.from(flat.subarray(flat.indexOf(path) - 8))
    duplicate.write(path.toUpperCase(), 8)
    await writeFile(join(root, '.tree'), Buffer.concat([desktopTree(flat), duplicate]))
    expect((await readPaper(root, doc, selected)).indexed).toBe(false)
    await unlink(join(root, path))
    const stale = desktopTree(flat)
    stale.write(path.toUpperCase(), stale.indexOf(path))
    await writeFile(join(root, '.tree'), stale)
    expect((await readPaper(root, doc, selected)).indexed).toBe(false)
}))

test('a moved PDF sheet keeps its resolved background, not a sibling’s template or page number', () => fixture(async root => {
    await index(root)
    const start = await readPaper(root, doc, page)
    const moved = { ...book, pages: [other, page], redirectionPageMap: [-1, 0] }
    await writeFile(join(root, content), JSON.stringify(moved))
    await writeFile(join(root, data), 'Dots\nBlank\n')
    const stale = await readPaper(root, doc, page)
    expect(stale.native?.scope).toBe(start.native!.scope)
    expect(stale.revision).not.toBe(start.revision)
    expect(stale.context).not.toBe(start.context)
    expect(stale.indexed).toBe(false)
    await index(root)
    const current = await readPaper(root, doc, page)
    expect(current.indexed).toBe(true)
    expect(current.template).toBe('Blank')
    expect(current.native?.scope).toBe(start.native!.scope)
    for (const changed of [
        { ...moved, redirectionPageMap: [-1, 1] },
        { ...moved, redirectionPageMap: undefined }, // implicit position is now 1
        { ...moved, customZoomCenterX: 20 },
        { ...moved, extraMetadata: { LastCustomIdentity: 'unknown' } },
    ]) {
        await writeFile(join(root, content), JSON.stringify(changed))
        await index(root)
        expect((await readPaper(root, doc, page)).native?.scope).not.toBe(start.native!.scope)
    }
}))

test('v1 notebooks bind a moved page to the paper under its UUID', () => fixture(async root => {
    await unlink(join(root, pdf))
    const write = async (pages: string[], sidecar: string) => {
        await writeFile(join(root, content), JSON.stringify({ formatVersion: 1, fileType: '', pages, pageCount: pages.length }))
        await writeFile(join(root, data), sidecar)
        await index(root, [meta, content, data, ink])
        return readPaper(root, doc, page)
    }
    const start = await write([page, other], 'Blank\nDots\n')
    const moved = await write([other, id(7), page], 'Dots\nGrid\nBlank\n')
    expect(moved.indexed).toBe(true)
    expect(moved.native?.scope).toBe(start.native!.scope)
    expect((await write([other, page], 'Blank\nDots\n')).native?.scope).not.toBe(start.native!.scope)
}))

test('only the authors of the selected paper registers affect the binding', () => fixture(async root => {
    const write = async (actor: string, slot: number, clock = 1) => {
        const stamp = slot + ':' + clock
        const uuids = [{ first: id(100 + slot), second: 4 }, { first: actor, second: slot }]
        const pages = [
            { id: page, idx: { value: 'aa', timestamp: stamp }, redir: { value: 0, timestamp: stamp } },
            { id: other, idx: { value: 'bb', timestamp: '4:1' }, redir: { value: slot } },
        ]
        await writeFile(join(root, content), JSON.stringify({ formatVersion: 2, fileType: 'pdf', cPages: { uuids, pages } }))
        await index(root)
        const result = await readPaper(root, doc, page)
        expect(result.indexed).toBe(true)
        return result.native!.scope
    }
    const start = await write(id(6), 1)
    expect(await write(id(6), 2)).toBe(start)
    expect(await write(id(7), 1)).not.toBe(start)
    expect(await write(id(6), 1, 2)).not.toBe(start)
}))

test('template rows follow the live order and require a resolved selection before handoff', () => fixture(async root => {
    await unlink(join(root, pdf))
    const live = { id: page, idx: { value: 'aa' } }
    const pages = [{ id: other, idx: { value: 'aa' } }, { id: id(10), deleted: { value: 1 } }, live]
    const write = async (sidecar: string | Buffer) => {
        await writeFile(join(root, content), JSON.stringify({ fileType: 'notebook', formatVersion: 2, cPages: { pages } }))
        await writeFile(join(root, data), sidecar)
        await index(root, [meta, content, data, ink])
        return readPaper(root, doc, page)
    }
    const start = await write('Lines\r\nBlank\r\n')
    expect(start).toMatchObject({ template: 'Blank', indexed: true })
    expect((await write('Dots\nBlank\n')).native?.scope).toBe(start.native!.scope)
    expect((await write('Blank\nLines\n')).native?.scope).not.toBe(start.native!.scope)
    for (const bad of ['Dots\n', 'Dots\nBlank\nLines\n', 'Dots\n\n', Buffer.from([0xff])]) {
        const current = await write(bad)
        expect(current).toMatchObject({ indexed: false, ambiguousTemplate: true })
        expect(current.ink).toEqual(native)
        expect(current.native?.scope).not.toBe(start.native!.scope)
    }
    Object.assign(live, { template: { value: 'Grid' } })
    expect(await write('Dots\n')).toMatchObject({ indexed: true, template: 'Grid' })
}))

test('an unstamped Blank and no background can agree without ignoring a new register', () => fixture(async root => {
    await unlink(join(root, pdf))
    await unlink(join(root, data))
    const scope = async (template?: unknown) => {
        const pages = [{ id: page, idx: { value: 'aa' }, template }]
        await writeFile(join(root, content), JSON.stringify({ fileType: 'notebook', formatVersion: 2, cPages: { pages } }))
        await index(root, [meta, content, ink])
        return (await readPaper(root, doc, page)).native!.scope
    }
    const plain = await scope()
    expect(await scope({ value: 'Blank' })).toBe(plain)
    expect(await scope({ value: 'Blank', timestamp: '0:123' })).not.toBe(plain)
    expect(await scope({ value: 'Lines' })).not.toBe(plain)
    expect(await scope({ value: null })).not.toBe(plain)
    expect((await readPaper(root, doc, page)).indexed).toBe(false)
}))

test('ambiguous author tables and raw register stamps cannot alias a resolved page owner', () => fixture(async root => {
    const actor = 'aaaaaaaa-1111-4222-8333-444444444444'
    const owner = { first: actor, second: 1 }
    const moved = { first: actor, second: 2 }
    const scope = async (uuids: unknown, timestamp: string) => {
        const pages = [
            { id: page, idx: { value: 'aa' }, redir: { value: 0, timestamp } },
            { id: other, idx: { value: 'bb' }, redir: { value: -1 } },
        ]
        await writeFile(join(root, content), JSON.stringify({ formatVersion: 2, fileType: 'pdf', cPages: { uuids, pages } }))
        await index(root)
        return (await readPaper(root, doc, page)).native!.scope
    }
    const valid = await scope([owner], '1:2')
    expect(await scope([{ first: id(6), second: 1 }, moved], '2:2')).toBe(valid)
    for (const [table, stamp] of [
        [[owner, moved], '2:2'],
        [[owner, { first: actor.toUpperCase(), second: 2 }], '1:2'],
        [[owner, { first: id(6), second: 1 }], '1:2'],
        [[{ first: [actor], second: 1 }], '1:2'],
        [[{ ...owner, generation: 2 }], '1:2'],
        [[owner], '01:2'],
        [[owner], actor + ':2'],
        [undefined, actor + ':2'],
    ] as const) expect(await scope(table, stamp)).not.toBe(valid)
    // An unresolved slot must keep the table, even when its owner was omitted.
    expect(await scope([owner], '3:2')).not.toBe(await scope([moved], '3:2'))
}))

test('only a changed Weft shortcut marks a local session as out of date', () => fixture(async (_, home) => {
    const { shortcutUpdated } = await import('../src/mac')
    const archive = 'a'.repeat(64), next = 'b'.repeat(64)
    const bin = join(home, '.local/bin')
    const path = join(bin, 'try-weft')
    const pin = (hash: string) => "#!/bin/sh\n# Weft Mac trial launcher\n    archive='" + hash + "'\n"
    expect(await shortcutUpdated(home, archive)).toBeFalse()
    await mkdir(bin, { recursive: true })
    await writeFile(path, pin(archive))
    expect(await shortcutUpdated(home, archive)).toBeFalse()
    await writeFile(path, pin(next))
    expect(await shortcutUpdated(home, archive)).toBeTrue()
    expect(await shortcutUpdated(home, '')).toBeFalse()
    await rename(path, path + '.real')
    await symlink(path + '.real', path)
    expect(await shortcutUpdated(home, archive)).toBeFalse()
    await unlink(path)
    await writeFile(path, "    archive='" + next + "'\n")
    expect(await shortcutUpdated(home, archive)).toBeFalse()
}))
