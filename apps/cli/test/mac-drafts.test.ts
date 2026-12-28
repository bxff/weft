import { beforeAll, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import init, { desktop_edit } from '../../../device/target/revisions/weft_revisions.js'
import { RmDocument, Pen, PenColor, END_MARKER } from '../../../packages/rm-format/src/index'
import { polylineToPoints } from '../../../packages/rm-ink/src/points'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import { archiveSheet, openSheet, saveSheet, sendSheet, type Sheet } from '../src/mac-drafts'
import { index } from './mac-index'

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
    await save(sheet)
    const again = await save(sheet, first)
    expect(again.version).not.toBe(saved.version)
    await expect(sendSheet(sheet, saved.version, exchange)).rejects.toThrow('another window')
    await expect(archiveSheet(sheet, saved.version)).rejects.toThrow('another window')
    await expect(saveSheet(sheet, saved.version, value)).rejects.toThrow('another window')
    expect(await readFile(ink)).toEqual(original)
}))

test('native handoff needs an exact receipt and keeps a separate draft on concurrent desktop changes', () => desktop(async ({ sheet, ink, sync }) => {
    const draft = draw(original)
    const { version } = await save(sheet, draft)
    const target = draw(original)
    await writeFile(ink, target)
    await expect(sendSheet(sheet, version, exchange)).rejects.toThrow('Check sync')
    await sync()
    await expect(sendSheet(sheet, version, exchange)).rejects.toThrow('original changed')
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
    const unrelated = await save(sheet, draw(original), overlay)
    await expect(sendSheet(sheet, unrelated.version, exchange)).rejects.toThrow('shapes no longer match')
    expect(await readFile(ink)).toEqual(original)
    expect((await openSheet(sheet)).state).toBe('draft')
    const { version } = await save(sheet, outgoing, overlay)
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
    const { version } = await save(sheet, Buffer.from('short'))
    await expect(sendSheet(sheet, version, exchange)).rejects.toThrow('can’t send')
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
