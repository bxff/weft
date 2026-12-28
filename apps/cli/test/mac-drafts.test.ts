import { beforeAll, expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import init, { desktop_edit, desktop_merge, merge_scene } from '../../../device/target/revisions/weft_revisions.js'
import { RmDocument, Pen, PenColor, END_MARKER } from '../../../packages/rm-format/src/index'
import { polylineToPoints } from '../../../packages/rm-ink/src/points'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import { archiveSheet, detachedDraft, openSheet, saveSheet, sendSheet, type Sheet } from '../src/mac-drafts'
import { readPaper, type MacPaper } from '../src/mac-library'
import { index } from './mac-index'
import { otherPng, png, scene, stroke } from './mac-scene'

beforeAll(async () => {
    const bytes = await readFile(new URL('../../../device/target/revisions/weft_revisions_bg.wasm', import.meta.url))
    await init({ module_or_path: bytes })
})

const points = polylineToPoints([{ x: 2, y: 4 }, { x: 20, y: 12 }], { width: 14 })
const authorUuid = randomUUID()
const original = Buffer.from(RmDocument.empty(authorUuid).serialize())

function draw(previous: Buffer) {
    const doc = RmDocument.parse(previous)
    doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLUE, points,
        timestamp: END_MARKER, moveId: null, thicknessScale: 1, startingLength: 0,
    }, { authorUuid: randomUUID() })
    return Buffer.from(doc.serialize())
}

async function desktop<T>(run: (fixture: {
    sheet: Sheet; ink: string; sync: (include?: boolean) => Promise<Buffer>
}) => Promise<T>, blank = false) {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'weft-handoff-')))
    const root = join(home, 'Drawing folder ü')
    const doc = randomUUID(), page = randomUUID()
    const name = doc + '/' + page + '.rm'
    const ink = join(root, name)
    const sync = (include = true) => index(root, [doc + '.metadata', doc + '.content', ...include ? [name] : []])
    try {
        await mkdir(root)
        await writeFile(join(root, doc + '.metadata'), JSON.stringify({ type: 'DocumentType', parent: '', visibleName: 'Lab' }))
        await writeFile(join(root, doc + '.content'), JSON.stringify({ fileType: 'notebook', formatVersion: 2,
            cPages: { pages: [{ id: page, idx: { value: 'aa' } }] } }))
        if (!blank) {
            await mkdir(dirname(ink))
            await writeFile(ink, original)
        }
        await sync(!blank)
        return await run({ sheet: { home, root, doc, page }, ink, sync })
    } finally { await rm(home, { force: true, recursive: true }) }
}

async function save(sheet: Sheet, ink = draw(original), overlay = '') {
    const { version, base } = await openSheet(sheet)
    return saveSheet(sheet, version, { base, ink: ink.toString('base64'), overlay })
}

// Model Darwin's exchange in scratch space. Keep every displaced file so
// tests can check recovery even when the destination races the last check.
async function exchange(slot: string, target: string, replace: boolean) {
    if (replace) {
        await rename(target, slot + '.old')
        await rename(slot, target)
        await rename(slot + '.old', slot)
    } else {
        await link(slot, target)
        await unlink(slot)
    }
}

test('notebooks with an omitted or empty file type can send verified pages', async () => {
    for (const fileType of [undefined, '']) await desktop(async ({ sheet, ink, sync }) => {
        const path = join(sheet.root, sheet.doc + '.content')
        const layout = JSON.parse(await readFile(path, 'utf8'))
        await writeFile(path, JSON.stringify({ ...layout, fileType }))
        await sync()
        const next = draw(original)
        const { version } = await save(sheet, next)
        await sendSheet(sheet, version, exchange)
        expect(await readFile(ink)).toEqual(next)
        await sync()
        expect((await openSheet(sheet)).state).toBe('received')
    })
})

test('an untyped page with an EPUB source cannot be sent as notebook ink', () => desktop(async ({ sheet, ink, sync }) => {
    const base = join(sheet.root, sheet.doc)
    const layout = JSON.parse(await readFile(base + '.content', 'utf8'))
    delete layout.fileType
    await writeFile(base + '.content', JSON.stringify(layout))
    await sync()
    const { version } = await save(sheet)
    for (const ext of ['.epub', '.epub.remote']) {
        await writeFile(base + ext, 'book')
        await expect(sendSheet(sheet, version, exchange)).rejects.toThrow()
        expect(await readFile(ink)).toEqual(original)
        await unlink(base + ext)
    }
}))

test('two windows, including an edit undone back to identical bytes, stay distinct', () => desktop(async ({ sheet, ink }) => {
    const page = await openSheet(sheet)
    expect(page.indexed).toBe(true)
    const first = draw(original)
    const value = { base: page.base, ink: first.toString('base64'), overlay: '' }
    const races = await Promise.allSettled([saveSheet(sheet, '', value), saveSheet(sheet, '', value)])
    expect(races.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    const saved = await openSheet(sheet)
    expect(saved.ink).toBe(value.ink)
    expect(saved.state).toBe('draft')
    // Exercise A → B → A without silently dropping the previous pen.
    await save(sheet, first, Buffer.from('{"shapes":[]}').toString('base64'))
    const again = await save(sheet, first)
    expect(again.version).not.toBe(saved.version)
    await expect(sendSheet(sheet, saved.version, exchange)).rejects.toThrow('another window')
    await expect(archiveSheet(sheet, saved.version)).rejects.toThrow('another window')
    await expect(saveSheet(sheet, saved.version, value)).rejects.toThrow('another window')
    expect(await readFile(ink)).toEqual(original)
}))

test('concurrent appends need an exact receipt and review of both native strokes before handoff', () => desktop(async ({ sheet, ink, sync }) => {
    const draft = draw(original)
    const { version } = await save(sheet, draft)
    const target = draw(original)
    await writeFile(ink, target)
    await expect(sendSheet(sheet, version, exchange)).rejects.toThrow('Check sync')
    await sync()
    await expect(sendSheet(sheet, version, exchange)).rejects.toThrow('original changed')
    const combined = await openSheet(sheet)
    expect(combined.state).toBe('draft')
    expect(combined.merged).toBe(true)
    expect(lines(Buffer.from(combined.ink, 'base64'))).toEqual(new Map([...lines(draft), ...lines(target)]))
    expect(await readFile(ink)).toEqual(target)
    await expect(archiveSheet(sheet, version)).rejects.toThrow()
    await sendSheet(sheet, version, exchange, combined.base)
    expect((await openSheet(sheet)).state).toBe('waiting')
    await sync()
    expect((await openSheet(sheet)).state).toBe('received')
    expect(await readFile(ink)).toEqual(Buffer.from(combined.ink, 'base64'))
}))

test('unrelated page generations stay separate until the user explicitly archives the draft', () => desktop(async ({ sheet, ink, sync }) => {
    const draft = draw(original)
    const { version } = await save(sheet, draft)
    const target = draw(Buffer.from(RmDocument.empty(randomUUID()).serialize()))
    await writeFile(ink, target)
    await sync()
    const conflict = await openSheet(sheet)
    expect(conflict.state).toBe('conflict')
    expect(conflict.other).toBe(draft.toString('base64'))
    expect(conflict.ink).toBe(target.toString('base64'))
    await archiveSheet(sheet, version)
    expect((await openSheet(sheet)).state).toBe('original')
    expect(await readFile(ink)).toEqual(target)
    const archived = (await readdir(sheet.home, { recursive: true })).filter(f => f.endsWith('.json'))
    expect(archived).toHaveLength(1)
    expect(JSON.parse(await readFile(join(sheet.home, archived[0]!), 'utf8')).ink).toBe(conflict.other)
}))

test('one page, local pickup, then a pen returns from the tablet with the editable label intact', () => desktop(async ({ sheet, ink, sync }) => {
    const doc = RmDocument.parse(original)
    const shapes = { shapes: [] }
    applyOps(doc, shapes, [{
        type: 'upsert-shape',
        shape: { shapeId: 'shape:label', kind: 'text', props: { text: 'I' }, x: 5, y: 5, rotation: 0,
            renderRevision: 'I', version: { ts: 1, actor: 'a' } },
        parts: [{ partKey: 'glyph:0', strokes: [{ points, color: 'black' }] }],
    }], { authorUuid })
    const outgoing = Buffer.from(doc.serialize())
    const overlay = Buffer.from(JSON.stringify(shapes)).toString('base64')
    await expect(save(sheet, draw(original), overlay)).rejects.toThrow('could not be verified')
    const { version } = await save(sheet, outgoing, overlay)
    await corruptInk(sheet, draw(original), async unrelated => {
        await expect(sendSheet(sheet, unrelated, exchange)).rejects.toThrow('shapes no longer match')
        expect(await readFile(ink)).toEqual(original)
    })
    expect(desktop_edit(original, outgoing)).toBe(true)
    const tree = await readFile(join(sheet.root, '.tree'))
    let displaced = ''
    await sendSheet(sheet, version, async (slot, file, replace) => {
        expect(replace).toBe(true)
        expect(file).toBe(ink)
        displaced = slot
        await exchange(slot, file, replace)
    })
    expect(await readFile(displaced)).toEqual(original)
    expect(await readFile(join(dirname(displaced), 'original.rm'))).toEqual(original)
    expect(await readFile(join(sheet.root, '.tree'))).toEqual(tree)
    expect((await openSheet(sheet)).state).toBe('waiting')
    await sync()
    expect((await openSheet(sheet)).state).toBe('received')
    const added = draw(outgoing)
    await writeFile(ink, added)
    expect((await openSheet(sheet)).state).toBe('conflict')
    await sync()
    const current = await openSheet(sheet)
    expect(current.state).toBe('received')
    expect(current.ink).toBe(added.toString('base64'))
    expect(current.overlay).toBe(overlay)
    await writeFile(ink, draw(original))
    await sync()
    expect((await openSheet(sheet)).state).toBe('conflict')
}))

test('a first drawing can create its folder but can never overwrite a competing first drawing', () => desktop(async ({ sheet, ink, sync }) => {
    const added = draw(original)
    const { version } = await save(sheet, added)
    const raced = draw(original)
    await expect(sendSheet(sheet, version, async (slot, target, replace) => {
        expect(replace).toBe(false)
        await writeFile(target, raced)
        await exchange(slot, target, replace)
    })).rejects.toThrow()
    expect(await readFile(ink)).toEqual(raced)
    await unlink(ink)
    await sendSheet(sheet, version, exchange)
    expect(await readFile(ink)).toEqual(added)
    expect((await openSheet(sheet)).state).toBe('waiting')
    await sync()
    expect((await openSheet(sheet)).state).toBe('received')
}, true))

test('an intervening write stays disputed after pickup, even when exchange is interrupted', async () => {
    for (const interrupted of [false, true]) await desktop(async ({ sheet, sync }) => {
        const { version } = await save(sheet)
        const raced = draw(original)
        let displaced = ''
        await expect(sendSheet(sheet, version, async (slot, file, replace) => {
            displaced = slot
            await writeFile(file, raced)
            await exchange(slot, file, replace)
            if (interrupted) throw Error('crashed')
        })).rejects.toThrow(interrupted ? 'crashed' : 'during handoff')
        expect(await readFile(displaced)).toEqual(raced)
        expect(await readFile(join(dirname(displaced), 'original.rm'))).toEqual(original)
        const reopened = await openSheet(sheet)
        expect(reopened.state).toBe('review')
        expect(reopened.other).toBeDefined()
        expect(reopened.version).not.toBe(version)
        await sync()
        expect((await openSheet(sheet)).state).toBe('review')
        await expect(archiveSheet(sheet, reopened.version)).rejects.toThrow('during handoff')
        await expect(save(sheet)).rejects.toThrow()
        await expect(sendSheet(sheet, reopened.version, exchange)).rejects.toThrow()
    })
})


test('missing or damaged persisted input never permits a native write', () => desktop(async ({ sheet, ink }) => {
    await expect(save(sheet, original, 'not-base64')).rejects.toThrow('could not be verified')
    await expect(save(sheet, original, Buffer.from('{}').toString('base64'))).rejects.toThrow('could not be verified')
    await expect(save(sheet, Buffer.from('short'))).rejects.toThrow('could not be verified')
    const { version } = await save(sheet)
    await corruptInk(sheet, Buffer.from('short'), async bad => {
        await expect(sendSheet(sheet, bad, exchange)).rejects.toThrow('can’t send')
    })
    expect(await readFile(ink)).toEqual(original)
    const name = (await readdir(sheet.home, { recursive: true })).find(f => f.endsWith('draft.json'))!
    const file = join(sheet.home, name)
    await writeFile(file, 'broken json')
    await expect(openSheet(sheet)).rejects.toThrow('could not be verified')
    await expect(sendSheet(sheet, version, exchange)).rejects.toThrow('could not be verified')
    await unlink(file)
    await symlink(ink, file)
    await expect(openSheet(sheet)).rejects.toThrow()
    await expect(save(sheet)).rejects.toThrow()
    expect(await readFile(ink)).toEqual(original)
}))

test('a failed exchange can retry and an interrupted exchange never installs twice', () => desktop(async ({ sheet, ink, sync }) => {
    const next = draw(original)
    const { version } = await save(sheet, next)
    await expect(sendSheet(sheet, version, async () => { throw Error('quit app') })).rejects.toThrow('quit app')
    expect(await readFile(ink)).toEqual(original)
    expect((await openSheet(sheet)).state).toBe('draft')
    await expect(sendSheet(sheet, version, async (...args) => {
        await exchange(...args)
        throw Error('interrupted')
    })).rejects.toThrow('interrupted')
    expect(await readFile(ink)).toEqual(next)
    expect((await openSheet(sheet)).state).toBe('waiting')
    await sync()
    expect((await openSheet(sheet)).state).toBe('received')
    await expect(sendSheet(sheet, version, exchange)).rejects.toThrow()
    expect(await readFile(ink)).toEqual(next)
    const more = draw(next)
    await writeFile(ink, more)
    await sync()
    const recovered = await openSheet(sheet)
    expect(recovered.state).toBe('received')
    expect(recovered.ink).toBe(more.toString('base64'))
}))

// The native operation only ever targets this fixture. An open real desktop
// app should cause the production guard to refuse even a fixture handoff.
test.skipIf(process.platform !== 'darwin')('Darwin atomic exchange and the running-app guard', async () => {
    for (const blank of [false, true]) await desktop(async ({ sheet, ink }) => {
        const next = draw(original)
        const { version } = await save(sheet, next)
        try { await sendSheet(sheet, version) } catch (e) {
            if (!(e instanceof Error && /Quit the reMarkable/.test(e.message))) throw e
            if (blank) await expect(readFile(ink)).rejects.toMatchObject({ code: 'ENOENT' })
            else expect(await readFile(ink)).toEqual(original)
            expect((await openSheet(sheet)).state).toBe('draft')
            return
        }
        expect(await readFile(ink)).toEqual(next)
        expect((await openSheet(sheet)).state).toBe('waiting')
    }, blank)
})


test('a send retires the pre-send tab even if the desktop copy has since been indexed', () => desktop(async ({ sheet, sync }) => {
    const next = draw(original)
    const { version } = await save(sheet, next)
    const stale = await openSheet(sheet)
    const draft = { ink: draw(next).toString('base64'), overlay: '', base: stale.base }
    await sendSheet(sheet, version, exchange)
    const sent = await openSheet(sheet)
    expect(sent.version).not.toBe(stale.version)
    await expect(saveSheet(sheet, version, draft)).rejects.toThrow('another window')
    await expect(saveSheet(sheet, sent.version, { ...draft, base: sent.base })).rejects.toThrow()
    await sync()
    await expect(saveSheet(sheet, version, draft)).rejects.toThrow('another window')
    await saveSheet(sheet, sent.version, { ...draft, base: sent.base })
    expect((await openSheet(sheet)).state).toBe('draft')
}))

test('retiring a page or changing the receipt during exchange cannot report success', async () => {
    for (const file of ['.content', '.metadata', '.tree']) await desktop(async ({ sheet, sync }) => {
        const { version } = await save(sheet)
        const path = join(sheet.root, file === '.tree' ? file : sheet.doc + file)
        const prior = await readFile(path)
        await expect(sendSheet(sheet, version, async (...args) => {
            if (file === '.content') await writeFile(path, prior.toString().replace(sheet.page, randomUUID()))
            else await writeFile(path, Buffer.concat([prior, Buffer.from(' ')]))
            await exchange(...args)
        })).rejects.toThrow('during handoff')
        await writeFile(path, prior)
        await sync()
        expect((await openSheet(sheet)).state).toBe('review')
    })
})


test('a changed receipt cannot clear an interrupted exchange on refresh', () => desktop(async ({ sheet, sync }) => {
    const { version } = await save(sheet)
    await expect(sendSheet(sheet, version, async (...args) => {
        await sync(false)
        await exchange(...args)
        throw Error('crashed')
    })).rejects.toThrow('crashed')
    expect((await openSheet(sheet, true)).state).toBe('review')
    expect((await openSheet(sheet)).state).toBe('review')
    await sync()
    expect((await openSheet(sheet)).state).toBe('review')
}))

test('confirmed crash recovery survives a later change to lastModified', async () => {
    for (const blank of [false, true]) await desktop(async ({ sheet, ink, sync }) => {
        const next = draw(original)
        const { version } = await save(sheet, next)
        await expect(sendSheet(sheet, version, async (...args) => {
            await exchange(...args)
            throw Error('crashed')
        })).rejects.toThrow('crashed')
        const record = (await readdir(sheet.home, { recursive: true })).find(f => f.endsWith('handoff.json'))!
        const outcome = async () => JSON.parse(await readFile(join(sheet.home, record), 'utf8')).outcome
        expect((await openSheet(sheet, true)).state).toBe('waiting')
        expect(await outcome()).toBe('prepared')
        expect((await openSheet(sheet)).state).toBe('waiting')
        expect(await outcome()).toBe('installed')
        await sync()
        expect((await openSheet(sheet)).state).toBe('received')
        const meta = join(sheet.root, sheet.doc + '.metadata')
        await writeFile(meta, JSON.stringify({ ...JSON.parse(await readFile(meta, 'utf8')), lastModified: '5000' }))
        const pen = draw(next)
        await writeFile(ink, pen)
        await sync()
        const reopened = await openSheet(sheet)
        expect(reopened.state).toBe('received')
        expect(reopened.ink).toBe(pen.toString('base64'))
    }, blank)
})

const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const store = (sheet: Sheet) => join(sheet.home, 'Library/Application Support/Weft/Mac', hash(sheet.root), sheet.doc, sheet.page)

// A failed preflight cannot persist these bytes any more. Exercise the
// independent handoff guard against a corrupted record on disk as well.
async function corruptInk(sheet: Sheet, ink: Buffer, check: (version: string) => Promise<void>) {
    const path = join(store(sheet), 'draft.json')
    const prior = await readFile(path)
    const body = JSON.stringify({ ...JSON.parse(prior.toString()), ink: ink.toString('base64') })
    try {
        await writeFile(path, body)
        await check(hash(body))
    } finally { await writeFile(path, prior) }
}

// Compare native identities, payloads and erase records across author slot
// permutations. Identical geometry from independent writers is still two pens.
function lines(bytes: Buffer) {
    const doc = RmDocument.parse(bytes)
    const authors = doc.authorTable()
    const ref = (id: { part1: number; part2: number }) => [authors.get(id.part1) ?? 'system', id.part2].join(':')
    const result = new Map<string, unknown>()
    for (const b of doc.blocks) {
        if (b.type !== 'sceneLineItem') continue
        const key = ref(b.itemId)
        if (result.has(key)) throw Error('Duplicate line')
        result.set(key, {
            ...b, itemId: key, parentId: ref(b.parentId), leftId: ref(b.leftId), rightId: ref(b.rightId),
            line: b.line && { ...b.line, timestamp: ref(b.line.timestamp), moveId: b.line.moveId && ref(b.line.moveId) },
        })
    }
    return result
}

async function photos(sheet: Sheet, ink: string, source = scene()) {
    const { root, doc, page } = sheet
    const name = join(doc, page, source.name)
    const asset = join(root, name)
    await mkdir(dirname(asset))
    await writeFile(asset, png)
    await writeFile(ink, source.base)
    const sync = (include = true) => index(root, [
        doc + '.metadata', doc + '.content', join(doc, page + '.rm'), ...include ? [name] : [],
    ])
    await sync()
    return { ...source, asset, sync }
}

test('2,461 lines, one existing PNG, a projected shape and 37 new lines survive stock reading updates',
    () => desktop(async ({ sheet, ink }) => {
        const { base, next, overlay, asset, sync } = await photos(sheet, ink, scene(2461, 37))
        expect(lines(base).size).toBe(2461)
        expect(lines(next).size).toBe(2498)
        const prior = await openSheet(sheet)
        const { version } = await save(sheet, next, overlay)
        const dir = store(sheet)
        const raw = await readFile(join(dir, 'draft.json'))
        expect(JSON.parse(raw.toString())).toMatchObject({ format: 2, ancestor: hash(base) })
        expect(await readFile(join(dir, hash(base) + '.rm'))).toEqual(base)
        const metadata = join(sheet.root, sheet.doc + '.metadata'), content = join(sheet.root, sheet.doc + '.content')
        const edited = JSON.parse(await readFile(content, 'utf8'))
        edited.cPages.lastOpened = { value: sheet.page, timestamp: '1:52' }
        await writeFile(content, JSON.stringify(edited, null, 2))
        await writeFile(metadata, JSON.stringify({ type: 'DocumentType', visibleName: 'Renamed', parent: '',
            version: 7, lastModified: '7', lastOpened: '8', lastOpenedPage: 0 }))
        await expect(sendSheet(sheet, version, exchange)).rejects.toThrow('Check sync')
        await sync()
        const draft = await openSheet(sheet)
        expect(draft.base).toBe(prior.base)
        expect(draft).toMatchObject({ state: 'draft', indexed: true, merged: false, version, overlay })
        expect(draft.ink).toBe(next.toString('base64'))
        expect(await readFile(join(dir, 'draft.json'))).toEqual(raw)
        await sendSheet(sheet, version, exchange)
        expect(await readFile(ink)).toEqual(next)
        expect(await readFile(asset)).toEqual(png)
        expect((await openSheet(sheet)).state).toBe('waiting')
        await sync()
        expect(await openSheet(sheet)).toMatchObject({ state: 'received', overlay })
        const tablet = draw(next)
        await writeFile(ink, tablet)
        await sync()
        expect(await openSheet(sheet)).toMatchObject({ state: 'received', overlay, ink: tablet.toString('base64') })
        expect(await readFile(asset)).toEqual(png)
    }), 20_000)

test('independent appends and opposite erasures join with a photo and survive an interrupted exchange', () => desktop(async ({ sheet, ink }) => {
    const { base, local, remote, authorUuid, marks, overlay, asset, sync } = await photos(sheet, ink, scene(4, 2))
    local.tombstone(marks[0]!.itemId)
    remote.tombstone(marks[1]!.itemId)
    const left = Buffer.from(local.serialize()), right = Buffer.from(remote.serialize())
    const { version } = await save(sheet, left, overlay)
    const raw = await readFile(join(store(sheet), 'draft.json'))
    await writeFile(ink, right)
    expect((await openSheet(sheet)).state).toBe('conflict')
    await sync()
    const view = await openSheet(sheet)
    expect(view).toMatchObject({ state: 'draft', merged: true, overlay, version })
    const output = Buffer.from(view.ink, 'base64')
    const expected = new Map([...lines(left), ...lines(right)])
    const erased = authorUuid + ':' + marks[0]!.itemId.part2
    expected.set(erased, lines(left).get(erased))
    expect(expected.size).toBe(7)
    expect(lines(output)).toEqual(expected)
    const imageBlocks = (bytes: Buffer) => RmDocument.parse(bytes).blocks.filter(b =>
        b.type === 'sceneImageInfo' || b.type === 'sceneImageItem')
    expect(imageBlocks(output)).toEqual(imageBlocks(base))
    expect(imageBlocks(output)).toHaveLength(2)
    expect(await openSheet(sheet, true)).toEqual(view)
    expect(await readFile(ink)).toEqual(right)
    await expect(sendSheet(sheet, version, async (...args) => {
        await exchange(...args)
        throw Error('interrupted')
    }, view.base)).rejects.toThrow('interrupted')
    expect(await readFile(join(store(sheet), 'draft.json'))).toEqual(raw)
    expect(await readFile(ink)).toEqual(output)
    expect(await readFile(asset)).toEqual(png)
    expect(await openSheet(sheet, true)).toMatchObject({ state: 'waiting', ink: view.ink, overlay })
    expect((await openSheet(sheet)).state).toBe('waiting')
    await sync()
    const received = await openSheet(sheet)
    expect(received).toMatchObject({ state: 'received', ink: view.ink, overlay })
    await expect(sendSheet(sheet, received.version, exchange)).rejects.toThrow()
    const receipt = JSON.parse(await readFile(join(store(sheet), 'handoff.json'), 'utf8'))
    const archive = join(store(sheet), receipt.archive)
    expect(await readFile(join(archive, 'original.rm'))).toEqual(right)
    expect(await readFile(join(archive, 'exchange.rm'))).toEqual(right)
    const delivered = join(archive, 'delivery.json')
    expect(hash(await readFile(delivered))).toBe(receipt.delivery)
    await writeFile(delivered, '{}')
    expect((await openSheet(sheet)).state).toBe('review')
}))

test('a pen before first save, later local edits and another remote save keep each exact ancestor', () => desktop(async ({ sheet, ink, sync }) => {
    let opened!: MacPaper
    const first = await openSheet(sheet, false, paper => { opened = paper })
    const left = draw(original), right = draw(original)
    await writeFile(ink, right)
    await sync()
    const value = { base: first.base, ink: left.toString('base64'), overlay: '' }
    await expect(saveSheet(sheet, '', value)).rejects.toThrow('another window')
    const { version } = await saveSheet(sheet, '', value, opened)
    const combined = await openSheet(sheet)
    const next = draw(Buffer.from(combined.ink, 'base64'))
    const edited = await saveSheet(sheet, version, { ...value, base: combined.base, ink: next.toString('base64') })
    const dir = store(sheet)
    for (const ancestor of [original, right]) expect(await readFile(join(dir, hash(ancestor) + '.rm'))).toEqual(ancestor)
    const archive = (await readdir(dir)).find(name => name.endsWith('.json') && name !== 'draft.json')!
    expect(JSON.parse(await readFile(join(dir, archive), 'utf8')).ink).toBe(value.ink)
    const remote = draw(right)
    await writeFile(ink, remote)
    await sync()
    await expect(sendSheet(sheet, edited.version, exchange, combined.base)).rejects.toThrow('original changed')
    const latest = await openSheet(sheet)
    expect(latest.merged).toBe(true)
    expect(lines(Buffer.from(latest.ink, 'base64'))).toEqual(new Map([...lines(next), ...lines(remote)]))
    await sendSheet(sheet, edited.version, exchange, latest.base)
    expect(await readFile(ink)).toEqual(Buffer.from(latest.ink, 'base64'))
}))

test('missing, remote, damaged, unindexed or replaced photo bytes cannot authorize an install', () => desktop(async ({ sheet, ink }) => {
    const { base, next, asset, sync } = await photos(sheet, ink)
    const { version } = await save(sheet, next)
    await sync(false)
    await expect(sendSheet(sheet, version, exchange)).rejects.toThrow('Check sync')
    await sync()
    await writeFile(asset + '.remote', '')
    await expect(sendSheet(sheet, version, exchange)).rejects.toThrow('Check sync')
    await unlink(asset + '.remote')
    await unlink(asset)
    await expect(sendSheet(sheet, version, exchange)).rejects.toThrow('Check sync')
    await writeFile(asset, 'not a png')
    await sync()
    await expect(sendSheet(sheet, version, exchange)).rejects.toThrow('Check sync')
    await writeFile(asset, otherPng)
    await sync()
    const replaced = await openSheet(sheet)
    expect(replaced).toMatchObject({ state: 'conflict', indexed: true, other: next.toString('base64') })
    await expect(sendSheet(sheet, version, exchange, replaced.base)).rejects.toThrow('original changed')
    expect(await readFile(ink)).toEqual(base)
    await writeFile(asset, png)
    await sync()
    const registry = RmDocument.parse(next)
    const info = registry.blocks.find(b => b.type === 'sceneImageInfo')!
    const photo = info.images[0]!
    info.images[0] = { ...photo, filename: { ...photo.filename, value: 'substitute.png' } }
    const corrupt = Buffer.from(registry.serialize())
    await expect(save(sheet, corrupt)).rejects.toThrow('could not be verified')
    expect((await openSheet(sheet)).version).toBe(version)
    await corruptInk(sheet, corrupt, async bad => {
        await expect(sendSheet(sheet, bad, exchange)).rejects.toThrow('can’t send')
    })
    expect(await readFile(ink)).toEqual(base)
    const restored = await save(sheet, next)
    await expect(sendSheet(sheet, restored.version, async (...args) => {
        await writeFile(asset, otherPng)
        await exchange(...args)
    })).rejects.toThrow('during handoff')
    await sync()
    expect((await openSheet(sheet)).state).toBe('review')
}))

test('an old draft with no retained original or receipt can only migrate against the exact legacy base', async () => {
    for (const match of [false, true]) await desktop(async ({ sheet, ink, sync }) => {
        const draft = draw(original)
        const dir = store(sheet)
        await mkdir(dir, { recursive: true })
        const base = (await readPaper(sheet.root, sheet.doc, sheet.page)).revision
        const legacy = Buffer.from(JSON.stringify({ base, ink: draft.toString('base64'), overlay: '' }))
        const path = join(dir, 'draft.json')
        await writeFile(path, legacy)
        if (!match) {
            const meta = join(sheet.root, sheet.doc + '.metadata')
            await writeFile(meta, JSON.stringify({ ...JSON.parse(await readFile(meta, 'utf8')), lastOpened: '2' }))
            await sync()
        }
        const view = await openSheet(sheet)
        expect(await readFile(path)).toEqual(legacy)
        if (!match) {
            expect(view).toMatchObject({ state: 'conflict', unsent: true, other: draft.toString('base64'),
                comparison: { bound: false, local: 1, desktop: 0 } })
            await expect(sendSheet(sheet, view.version, exchange, view.base)).rejects.toThrow()
            await expect(save(sheet)).rejects.toThrow('another window')
            expect(await readFile(path)).toEqual(legacy)
            expect(await readFile(ink)).toEqual(original)
        } else {
            expect(view.state).toBe('draft')
            const migrated = await save(sheet, draw(draft))
            expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ format: 2, ancestor: hash(original) })
            await sendSheet(sheet, migrated.version, exchange)
            await sync()
            expect((await openSheet(sheet)).state).toBe('received')
        }
    })
})

test('a #520 image draft without a committed photo hash exposes its own overlay, never a guessed binding', () => desktop(async ({ sheet, ink }) => {
    const { base, next, overlay } = await photos(sheet, ink, scene(2461, 37))
    const dir = store(sheet)
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'draft.json')
    const old = Buffer.from(JSON.stringify({
        base: (await readPaper(sheet.root, sheet.doc, sheet.page)).revision,
        ink: next.toString('base64'), overlay, id: randomUUID(),
    }))
    await writeFile(file, old)
    const conflict = await openSheet(sheet)
    expect(conflict).toMatchObject({
        state: 'conflict', indexed: true, unsent: true, otherOverlay: overlay,
        comparison: { local: 37, desktop: 0, shapes: 1, bound: false },
    })
    await expect(sendSheet(sheet, conflict.version, exchange, conflict.base)).rejects.toThrow()
    expect(await readFile(file)).toEqual(old)
    expect(await readFile(ink)).toEqual(base)
}))

test('a missing, modified or linked ancestor never downgrades to an unverified send', () => desktop(async ({ sheet, ink }) => {
    const { version } = await save(sheet)
    const prior = join(store(sheet), hash(original) + '.rm')
    for (const kind of ['modified', 'missing', 'linked']) {
        if (kind === 'modified') await writeFile(prior, draw(original))
        if (kind === 'missing') await unlink(prior)
        if (kind === 'linked') await symlink(ink, prior)
        expect(await openSheet(sheet)).toMatchObject({ state: 'conflict', comparison: { bound: false } })
        await expect(save(sheet)).rejects.toThrow('could not be verified')
        await expect(sendSheet(sheet, version, exchange)).rejects.toThrow('original changed')
        expect(await readFile(ink)).toEqual(original)
    }
}))

test('explicit native tombstones are required even when every remaining stroke is identical', () => desktop(async ({ sheet, ink, sync }) => {
    const { base, next, overlay } = scene(3, 1, false)
    await writeFile(ink, base)
    await sync()
    const { version } = await save(sheet, next, overlay)
    const partial = RmDocument.parse(base)
    partial.blocks.pop()
    await writeFile(ink, partial.serialize())
    await sync()
    const view = await openSheet(sheet)
    expect(view).toMatchObject({ state: 'conflict', otherOverlay: overlay })
    await expect(sendSheet(sheet, version, exchange, view.base)).rejects.toThrow()
    expect(await readFile(ink)).toEqual(Buffer.from(partial.serialize()))
}))

test('a PDF remap, same-sized replacement, generation or template change cannot reuse a reviewed draft', () => desktop(async ({ sheet, ink }) => {
    const { doc, page, root } = sheet
    const content = join(root, doc + '.content'), pdf = join(root, doc + '.pdf')
    const layout = { fileType: 'pdf', formatVersion: 2, cPages: { pages: [
        { id: page, idx: { value: 'aa', timestamp: '1:1' }, redir: { value: 0 } },
    ] } }
    const sync = () => index(root, [doc + '.metadata', doc + '.content', doc + '.pdf', join(doc, page + '.rm')])
    const set = async (row: unknown, bytes = 'one') => {
        await writeFile(content, JSON.stringify({ ...layout, cPages: { pages: [row] } }))
        await writeFile(pdf, bytes)
        await sync()
    }
    const row = layout.cPages.pages[0]!
    await set(row)
    const { version } = await save(sheet)
    for (const changed of [
        { ...row, redir: { value: 1 } },
        { ...row, idx: { ...row.idx, timestamp: '2:1' } },
        { ...row, generation: 'different' },
        { ...row, template: { value: 'Dots' } },
        row,
    ]) {
        await set(changed, changed === row ? 'two' : 'one')
        const view = await openSheet(sheet)
        expect(view).toMatchObject({ state: 'conflict', indexed: true, comparison: { bound: false } })
        await expect(sendSheet(sheet, version, exchange, view.base)).rejects.toThrow('original changed')
        expect(await readFile(ink)).toEqual(original)
    }
    await set(row)
    expect((await openSheet(sheet)).state).toBe('draft')
}))

test('a native erase on the returned page also retires the matching editable label', () => desktop(async ({ sheet, ink }) => {
    const { next, overlay, local, sync } = await photos(sheet, ink)
    const { version } = await save(sheet, next, overlay)
    await sendSheet(sheet, version, exchange)
    await sync()
    const label = local.blocks.filter(b => b.type === 'sceneLineItem').at(-1)!
    expect(local.tombstone(label.itemId)).toBe(true)
    const returned = Buffer.from(local.serialize())
    await writeFile(ink, returned)
    await sync()
    const current = await openSheet(sheet)
    expect(current).toMatchObject({ state: 'received', ink: returned.toString('base64') })
    expect(JSON.parse(Buffer.from(current.overlay, 'base64').toString()).shapes).toEqual([])
}))

test('old prepared and installed receipts without a merged delivery remain recoverable after restart', () => desktop(async ({ sheet, ink, sync }) => {
    const dir = store(sheet)
    const archive = randomUUID(), prior = await readPaper(sheet.root, sheet.doc, sheet.page)
    const next = draw(original)
    const draft = Buffer.from(JSON.stringify({ base: prior.revision, ink: next.toString('base64'), overlay: '', id: randomUUID() }))
    await mkdir(join(dir, archive), { recursive: true })
    await writeFile(join(dir, 'draft.json'), draft)
    await writeFile(join(dir, archive, 'exchange.rm'), original)
    await writeFile(join(dir, archive, 'original.rm'), original)
    await writeFile(join(dir, 'handoff.json'), JSON.stringify({
        version: hash(draft), previous: hash(original), archive, receipt: prior.receipt, context: prior.context, outcome: 'prepared',
    }))
    await writeFile(ink, next)
    expect((await openSheet(sheet)).state).toBe('waiting')
    await sync()
    expect((await openSheet(sheet)).state).toBe('received')
    expect(await readFile(join(dir, 'draft.json'))).toEqual(draft)
}))

test('competing values at the same author clock must not select a whole-page winner', () => desktop(async ({ sheet, ink, sync }) => {
    const current = RmDocument.parse(original)
    const author = randomUUID()
    const concurrent = (color: PenColor) => {
        const copy = RmDocument.parse(current.serialize())
        copy.appendLine({ kind: 'line', tool: Pen.FINELINER_2, color, points, timestamp: END_MARKER,
            moveId: null, thicknessScale: 1, startingLength: 0 }, { authorUuid: author })
        return Buffer.from(copy.serialize())
    }
    const draft = concurrent(PenColor.BLUE), other = concurrent(PenColor.RED)
    const { version } = await save(sheet, draft)
    await writeFile(ink, other)
    await sync()
    const view = await openSheet(sheet)
    expect(view).toMatchObject({ state: 'conflict', other: draft.toString('base64'), comparison: { local: 1, desktop: 1 } })
    await expect(sendSheet(sheet, version, exchange, view.base)).rejects.toThrow()
    expect(await readFile(ink)).toEqual(other)
}))

test('a snapshot from a second library cannot seed, send or replace a draft at the same IDs', () => desktop(async ({ sheet, ink }) => {
    const root = join(sheet.home, 'second')
    await mkdir(join(root, sheet.doc), { recursive: true })
    const files = [sheet.doc + '.metadata', sheet.doc + '.content', join(sheet.doc, sheet.page + '.rm')]
    for (const name of files) await writeFile(join(root, name), await readFile(join(sheet.root, name)))
    await index(root, files)
    const peer = { ...sheet, root }
    let snapshot!: MacPaper
    const source = await openSheet(sheet, false, value => { snapshot = value })
    const payload = { base: source.base, ink: draw(original).toString('base64'), overlay: '' }
    await expect(saveSheet(peer, '', payload, snapshot)).rejects.toThrow('another window')
    const { version } = await saveSheet(sheet, '', payload, snapshot)
    for (const name of ['draft.json', hash(original) + '.rm']) {
        await writeFile(join(store(peer), name), await readFile(join(store(sheet), name)))
    }
    const view = await openSheet(peer)
    expect(view).toMatchObject({ state: 'conflict', comparison: { bound: false } })
    await expect(saveSheet(peer, version, { ...payload, base: view.base })).rejects.toThrow()
    await expect(sendSheet(peer, version, exchange, view.base)).rejects.toThrow()
    expect(await readFile(ink)).toEqual(original)
    expect(await readFile(join(root, files[2]!))).toEqual(original)
}))

test('an unsent draft remains visible when the current photo is an unsafe link', () => desktop(async ({ sheet, ink }) => {
    const { asset, next, overlay } = await photos(sheet, ink)
    const { version } = await save(sheet, next, overlay)
    const outside = join(sheet.home, 'outside.png')
    await rename(asset, outside)
    await symlink(outside, asset)
    const view = await openSheet(sheet)
    expect(view).toMatchObject({ state: 'conflict', other: next.toString('base64'), otherOverlay: overlay,
        indexed: false, missingAssets: true, comparison: { bound: false } })
    await expect(sendSheet(sheet, version, exchange, view.base)).rejects.toThrow('Check sync')
    expect(await readFile(outside)).toEqual(png)
}))

test('a tablet erase of an existing editable shape and a new Mac pen survive rebase and pickup', () => desktop(async ({ sheet, ink }) => {
    const { next, overlay, local, sync } = await photos(sheet, ink)
    const signed = await save(sheet, next, overlay)
    await sendSheet(sheet, signed.version, exchange)
    await sync()
    const more = draw(next)
    const saved = await save(sheet, more, overlay)
    const label = local.blocks.filter(b => b.type === 'sceneLineItem').at(-1)!
    expect(local.tombstone(label.itemId)).toBe(true)
    await writeFile(ink, local.serialize())
    await sync()
    const view = await openSheet(sheet)
    expect(view).toMatchObject({ state: 'draft', merged: true })
    expect(JSON.parse(Buffer.from(view.overlay, 'base64').toString()).shapes).toEqual([])
    const joined = lines(Buffer.from(view.ink, 'base64'))
    expect(joined).toEqual(new Map([...lines(more), ...lines(Buffer.from(local.serialize()))]))
    await sendSheet(sheet, saved.version, exchange, view.base)
    await sync()
    expect(await openSheet(sheet)).toMatchObject({ state: 'received', overlay: view.overlay, ink: view.ink })
}))

// A replay hash alone does not constrain where an item is painted. Keep the
// actual TypeScript tree walk as the oracle, independent of Rust's admission.
function paintOrder(bytes: Uint8Array) {
    const doc = RmDocument.parse(bytes), names = doc.authorTable()
    return [...doc.tree().walk()].flatMap(([id, item]) =>
        item.kind === 'line' || item.kind === 'image' ? [names.get(id.part1) + ':' + id.part2] : [])
}

test('a joined native pen cannot disappear behind an unchanged photo in either direction', () => {
    const { base: original, name } = scene(3, 2)
    const page = RmDocument.parse(original)
    const B = '29b14930-e68b-418d-a5aa-f9fcd1ba4945'
    const L = '31cce94a-ff51-45a1-972a-5e9746e03f14'
    const R = '205412cf-b496-4513-adc6-27b5b090ce0a'
    page.blocks.find(b => b.type === 'authorIds')!.authors.set(1, B)
    const base = page.serialize()
    const left = RmDocument.parse(base), right = RmDocument.parse(base)
    left.insertLineAt(stroke(12), { authorUuid: L, beforeIndex: 0 })
    right.insertLineAt(stroke(21), { authorUuid: R, beforeIndex: 0 })
    const mark = stroke(22)
    mark.points = mark.points.map(q => ({ ...q, x: q.x + 96, y: q.y - 60 }))
    right.appendLine(mark, { authorUuid: R })
    const l = left.serialize(), r = right.serialize()
    const old = paintOrder(base)
    expect(old).toEqual([15, 16, 17, 18].map(n => B + ':' + n))
    expect(paintOrder(l)).toEqual([L + ':19', ...old])
    expect(paintOrder(r)).toEqual([R + ':19', ...old, R + ':20'])
    expect(desktop_edit(base, l) && desktop_edit(base, r)).toBe(true)
    for (const [local, desktop] of [[l, r], [r, l]] as const) {
        const candidate = merge_scene(base, local, desktop, false, [name])!
        expect(paintOrder(candidate)).toEqual([L + ':19', R + ':19', R + ':20', ...old])
        expect(desktop_edit(r, candidate)).toBe(false)
        expect(desktop_merge(base, local, desktop)).toBeUndefined()
    }
})

test('a save cannot change an existing image or lose a draft-only pen, shape or tombstone', () => desktop(async ({ sheet, ink }) => {
    const { next, overlay, base, local, authorUuid, sync } = await photos(sheet, ink, scene(2, 2))
    const { version } = await save(sheet, next, overlay)
    const path = join(store(sheet), 'draft.json'), raw = await readFile(path)
    const view = await openSheet(sheet)
    const row = local.blocks.find(row => row.type === 'sceneImageItem')!
    const photo = { authorUuid, clock: row.itemId.part2 }
    const moved = RmDocument.parse(next), erased = RmDocument.parse(next)
    applyOps(moved, { shapes: [] }, [{ type: 'move-image', item: photo,
        vertices: [20,0,0,0,140,0,1,0,140,90,1,1,20,90,0,1] }], { authorUuid: randomUUID() })
    applyOps(erased, { shapes: [] }, [{ type: 'remove-ink', items: [photo] }], { authorUuid: randomUUID() })
    const omitted = RmDocument.parse(next)
    const added = omitted.blocks.filter(row => row.type === 'sceneLineItem' && row.itemId.part1 !== 1)
    expect(added).toHaveLength(2)
    omitted.blocks.splice(omitted.blocks.indexOf(added[0]!), 1)
    for (const bad of [moved, erased, omitted, RmDocument.parse(base)]) {
        await expect(saveSheet(sheet, version, {
            base: view.base, ink: Buffer.from(bad.serialize()).toString('base64'), overlay,
        })).rejects.toThrow()
        expect(await readFile(path)).toEqual(raw)
    }
    for (const empty of ['', Buffer.from('{"shapes":[]}').toString('base64')]) {
        await expect(saveSheet(sheet, version, { base: view.base, ink: view.ink, overlay: empty })).rejects.toThrow()
        expect(await readFile(path)).toEqual(raw)
    }
    const after = JSON.parse(Buffer.from(overlay, 'base64').toString())
    applyOps(local, after, [{ type: 'remove-shape', shapeId: 'shape:label', version: { ts: 2, actor: 'a' } }],
        { authorUuid: randomUUID() })
    const deleted = Buffer.from(local.serialize())
    const tombstone = Buffer.from(JSON.stringify(after)).toString('base64')
    await save(sheet, deleted, tombstone)
    await expect(save(sheet, deleted, '')).rejects.toThrow()
    expect((await openSheet(sheet)).overlay).toBe(tombstone)
    const pen = draw(deleted)
    const edited = await save(sheet, pen, tombstone)
    await sendSheet(sheet, edited.version, exchange)
    await sync()
    expect(await openSheet(sheet)).toMatchObject({ state: 'received', overlay: tombstone, ink: pen.toString('base64') })
}))

test('first indexed pickup after a merged handoff crash can include only incidental reading changes', async () => {
    for (const fault of ['none', 'unindexed', 'generation', 'photo', 'ancestor', 'slot', 'delivery']) {
        await desktop(async ({ sheet, ink }) => {
            const { next, remote, overlay, sync, asset } = await photos(sheet, ink, scene(4, 2))
            const { version } = await save(sheet, next, overlay)
            const right = Buffer.from(remote.serialize())
            await writeFile(ink, right)
            await sync()
            const merged = await openSheet(sheet)
            expect(merged.merged).toBe(true)
            await expect(sendSheet(sheet, version, async (...args) => {
                await exchange(...args)
                throw Error('stopped after swap')
            }, merged.base)).rejects.toThrow('stopped after swap')
            const dir = store(sheet), receipt = join(dir, 'handoff.json')
            const record = async () => JSON.parse(await readFile(receipt, 'utf8'))
            const archive = join(dir, (await record()).archive)
            const meta = join(sheet.root, sheet.doc + '.metadata')
            await writeFile(meta, JSON.stringify({ ...JSON.parse(await readFile(meta, 'utf8')), lastModified: '402', version: 10 }))
            if (fault === 'generation') {
                const content = join(sheet.root, sheet.doc + '.content')
                const layout = JSON.parse(await readFile(content, 'utf8'))
                layout.cPages.pages[0].generation = 'new'
                await writeFile(content, JSON.stringify(layout))
            }
            if (fault === 'photo') await writeFile(asset, otherPng)
            if (fault === 'ancestor') await unlink(join(dir, hash(right) + '.rm'))
            if (fault === 'slot') await writeFile(join(archive, 'exchange.rm'), draw(right))
            if (fault === 'delivery') await unlink(join(archive, 'delivery.json'))
            if (fault !== 'unindexed') await sync()
            const state = fault === 'none' ? 'received' : 'review'
            expect((await openSheet(sheet, true)).state).toBe(state)
            expect((await record()).outcome).toBe('prepared')
            const reopened = await openSheet(sheet)
            expect(reopened.state).toBe(state)
            if (fault === 'none') {
                expect((await record()).outcome).toBe('installed')
                expect(reopened).toMatchObject({ ink: merged.ink, overlay: merged.overlay })
            }
            let swaps = 0
            await expect(sendSheet(sheet, reopened.version, async () => { swaps++ }, reopened.base)).rejects.toThrow()
            expect(swaps).toBe(0)
            expect((await openSheet(sheet)).state).toBe(state)
        })
    }
})

test('a verified pickup can seed the first save even after the tablet appends again', () => desktop(async ({ sheet, ink }) => {
    const { next, overlay, sync } = await photos(sheet, ink, scene(8, 2))
    const sent = await save(sheet, next, overlay)
    await sendSheet(sheet, sent.version, exchange)
    await sync()
    let opened!: MacPaper
    const received = await openSheet(sheet, false, paper => { opened = paper })
    expect(received.state).toBe('received')
    const right = draw(next), left = draw(next)
    await writeFile(ink, right)
    await sync()
    const value = { base: received.base, ink: left.toString('base64'), overlay }
    await expect(saveSheet(sheet, received.version, value)).rejects.toThrow('another window')
    const { version } = await saveSheet(sheet, received.version, value, opened)
    await expect(saveSheet(sheet, received.version, value, opened)).rejects.toThrow('another window')
    await expect(sendSheet(sheet, version, exchange, received.base)).rejects.toThrow('original changed')
    expect(await readFile(ink)).toEqual(right)
    const latest = await openSheet(sheet)
    expect(latest).toMatchObject({ state: 'draft', merged: true, overlay })
    expect(lines(Buffer.from(latest.ink, 'base64'))).toEqual(new Map([...lines(left), ...lines(right)]))
    await sendSheet(sheet, version, exchange, latest.base)
    await sync()
    expect(await openSheet(sheet)).toMatchObject({ state: 'received', ink: latest.ink, overlay })
}))

test('equal clocks cannot rewrite an editable label, invent a deletion or undo independent fields', () => desktop(async ({ sheet, ink }) => {
    const { next, overlay } = await photos(sheet, ink)
    await save(sheet, next, overlay)
    const path = join(store(sheet), 'draft.json')
    const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64')
    const data = JSON.parse(Buffer.from(overlay, 'base64').toString())
    const label = data.shapes[0]
    async function refuse(bad: unknown) {
        const prior = await readFile(path)
        await expect(save(sheet, next, encode(bad))).rejects.toThrow('could not be verified')
        expect(await readFile(path)).toEqual(prior)
    }
    const rewritten = structuredClone(data)
    rewritten.shapes[0].props.richText.content[0].content[0].text = 'another shape'
    await refuse(rewritten)
    await refuse({ shapes: [], tombstones: { [label.shapeId]: label.version } })
    await refuse({ shapes: [label], tombstones: { [label.shapeId]: label.version } })
    await refuse({ shapes: [label], tombstones: { [label.shapeId]: { ts: 0, actor: 'a' } } })
    await refuse({ shapes: [{ ...label, x: 20 }] })
    const later = { ts: 2, actor: 'a' }
    const newer = { ts: 3, actor: 'a' }
    const ordered = { ...label, opacity: 0.6, opacityVersion: later, browserIndex: 'a1', browserIndexVersion: newer }
    await save(sheet, next, encode({ shapes: [ordered] }))
    await refuse({ shapes: [label] })
    await refuse({ shapes: [{ ...ordered, opacity: 0.7 }] })
    await refuse({ shapes: [{ ...ordered, browserIndex: 'a2' }] })
    await refuse({ shapes: [{ ...ordered, ...rewritten.shapes[0], version: later, propsVersion: label.version }] })
    await refuse({ shapes: [{ ...ordered, version: later, x: 100, poseVersion: label.version }] })
    const changed = { ...ordered, version: later, props: rewritten.shapes[0].props, propsVersion: later, poseVersion: label.version }
    await save(sheet, next, encode({ shapes: [changed] }))
    expect((await openSheet(sheet)).overlay).toBe(encode({ shapes: [changed] }))
}))

test('a real reorder can rebind native lines while a newer explicit release keeps those marks', () => desktop(async ({ sheet, ink }) => {
    const { local, next, overlay, authorUuid, marks } = await photos(sheet, ink, scene(8, 2))
    const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64')
    const data = JSON.parse(Buffer.from(overlay, 'base64').toString())
    const label = data.shapes[0]
    await save(sheet, next, overlay)
    const target = { authorUuid, clock: marks[0]!.itemId.part2 }
    applyOps(local, data, [{
        type: 'set-browser-index', shapeId: label.shapeId, index: 'a0',
        paint: { before: target, rank: 0 }, version: { ts: 2, actor: 'a' },
    }], { authorUuid: randomUUID() })
    const ordered = Buffer.from(local.serialize())
    expect(data.shapes[0].version).toEqual(label.version)
    expect(data.shapes[0].rendered).not.toEqual(label.rendered)
    await save(sheet, ordered, encode(data))
    expect((await openSheet(sheet)).overlay).toBe(encode(data))
    const edited = draw(ordered)
    await expect(save(sheet, edited, encode({ shapes: [], tombstones: {
        [label.shapeId]: label.version,
    } }))).rejects.toThrow('could not be verified')
    expect((await openSheet(sheet)).ink).toBe(ordered.toString('base64'))
    applyOps(local, data, [{ type: 'release-shape', shapeId: label.shapeId, version: { ts: 3, actor: 'a' } }],
        { authorUuid: randomUUID() })
    expect(data.shapes).toHaveLength(0)
    expect(Buffer.from(local.serialize())).toEqual(ordered)
    await save(sheet, ordered, encode(data))
    expect((await openSheet(sheet)).overlay).toBe(encode(data))
}))

test('a verified native erase and an explicit detached release both retire only their original label', async () => {
    for (const release of [false, true]) await desktop(async ({ sheet, ink }) => {
        const { local, next, overlay } = await photos(sheet, ink)
        const data = JSON.parse(Buffer.from(overlay, 'base64').toString())
        const label = data.shapes[0]
        const encode = () => Buffer.from(JSON.stringify(data)).toString('base64')
        if (release) {
            label.state = 'detached'
            label.renderRevision = ''
        }
        await save(sheet, next, encode())
        if (release) {
            applyOps(local, data, [{ type: 'release-shape', shapeId: label.shapeId,
                expectedDetached: structuredClone(label), version: { ts: 2, actor: 'a' } }], { authorUuid: randomUUID() })
        } else {
            const last = local.blocks.filter(row => row.type === 'sceneLineItem').at(-1)!
            expect(local.tombstone(last.itemId)).toBe(true)
            data.shapes = []
            data.tombstones = { [label.shapeId]: label.version }
        }
        const bytes = Buffer.from(local.serialize())
        expect(bytes.equals(next)).toBe(release)
        expect(data.shapes).toHaveLength(0)
        await save(sheet, bytes, encode())
        expect(await openSheet(sheet)).toMatchObject({ state: 'draft', ink: bytes.toString('base64'), overlay: encode() })
    })
})

test('two first drawings share a verified blank seed and survive send', () => desktop(async ({ sheet, ink, sync }) => {
    const seed = Buffer.from(RmDocument.empty(sheet.page).serialize())
    const first = draw(seed), local = draw(first), remote = draw(seed)
    expect(await detachedDraft(sheet)).toBeUndefined()
    await save(sheet, first)
    const { version } = await save(sheet, local)
    await mkdir(dirname(ink))
    await writeFile(ink, remote)
    expect((await openSheet(sheet)).state).toBe('conflict')
    await sync()
    const merged = await openSheet(sheet)
    expect(merged.merged).toBe(true)
    expect(lines(Buffer.from(merged.ink, 'base64'))).toEqual(new Map([...lines(local), ...lines(remote)]))
    await sendSheet(sheet, version, exchange, merged.base)
    expect(await detachedDraft(sheet)).toBeUndefined()
    expect(await readFile(ink)).toEqual(Buffer.from(merged.ink, 'base64'))
}, true))

test('a blank origin requires an intact seed and compatible native generation', () => desktop(async ({ sheet, ink, sync }) => {
    const seed = Buffer.from(RmDocument.empty(sheet.page).serialize())
    const local = draw(seed)
    const { version } = await save(sheet, local)
    await mkdir(dirname(ink))
    await writeFile(ink, draw(original))
    await sync()
    expect((await openSheet(sheet)).state).toBe('conflict')
    await writeFile(ink, draw(seed))
    await sync()
    await writeFile(join(store(sheet), hash(seed) + '.rm'), original)
    expect((await openSheet(sheet)).state).toBe('conflict')
    await unlink(ink)
    expect(await detachedDraft(sheet)).toEqual({ ink: local.toString('base64'), overlay: '', version })
}, true))

test('an unrelated notebook page can be added without detaching a draft', () => desktop(async ({ sheet, sync }) => {
    const path = join(sheet.root, sheet.doc + '.content')
    const layout = JSON.parse(await readFile(path, 'utf8'))
    const update = async () => {
        await writeFile(path, JSON.stringify({ ...layout, pageCount: layout.cPages.pages.length }))
        await sync()
    }
    await update()
    const local = draw(original)
    await save(sheet, local)
    layout.cPages.pages.push({ id: randomUUID(), idx: { value: 'bb' } })
    await update()
    expect((await openSheet(sheet)).ink).toBe(local.toString('base64'))
    layout.cPages.pages[0].generation = 2
    await update()
    expect((await openSheet(sheet)).state).toBe('conflict')
}))
