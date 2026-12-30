import { beforeAll, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { onePagePdf } from '../../../e2e/pdf-fixture'
import init, { desktop_edit, desktop_merge, merge_scene } from '../../../device/target/revisions/weft_revisions.js'
import { RmDocument, Pen, PenColor, END_MARKER } from '../../../packages/rm-format/src/index'
import { polylineToPoints } from '../../../packages/rm-ink/src/points'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import { detachedDraft, openSheet, resolveDraft, saveSheet, sendFromMac, sendSheet, type Sheet } from '../src/mac-drafts'
import { readPaper, type MacPaper } from '../src/mac-library'
import { index } from './mac-index'
import { otherPng, png, redrawnLabel, scene, stroke } from './mac-scene'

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
    await expect(resolveDraft(sheet, saved.version, saved.base, 'archive')).rejects.toThrow('another window')
    await expect(saveSheet(sheet, saved.version, value)).rejects.toThrow('another window')
    expect(await readFile(ink)).toEqual(original)
}))

test('one send includes a concurrent pen as soon as the desktop index catches up', () => desktop(async ({ sheet, ink, sync }) => {
    const draft = draw(original)
    const { version } = await save(sheet, draft)
    const target = draw(original)
    await writeFile(ink, target)
    await expect(sendSheet(sheet, version, exchange)).rejects.toThrow('Check sync')
    await sync()
    const combined = await openSheet(sheet, true)
    expect(combined.state).toBe('draft')
    expect(combined.merged).toBe(true)
    expect(lines(Buffer.from(combined.ink, 'base64'))).toEqual(new Map([...lines(draft), ...lines(target)]))
    expect(await readFile(ink)).toEqual(target)
    await expect(resolveDraft(sheet, version, combined.base, 'archive')).rejects.toThrow()
    await sendSheet(sheet, version, exchange)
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
    await expect(resolveDraft(sheet, version, '', 'archive')).rejects.toThrow()
    await resolveDraft(sheet, version, conflict.base, 'archive')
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
    expect(await readFile(join(store(sheet), hash(original) + '.rm'))).toEqual(original)
    expect(await readdir(dirname(displaced))).toEqual(['exchange.rm'])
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
        expect(await readFile(join(store(sheet), hash(original) + '.rm'))).toEqual(original)
        const reopened = await openSheet(sheet)
        expect(reopened.state).toBe('review')
        expect(reopened.other).toBeDefined()
        expect(reopened.version).not.toBe(version)
        await sync()
        expect((await openSheet(sheet)).state).toBe('review')
        await expect(resolveDraft(sheet, reopened.version, reopened.base, 'archive')).rejects.toThrow('during handoff')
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
    // Determine the expected branch independently of the JXA bridge. A
    // refusal when the app isn't running must fail this test, including CI.
    const { status } = spawnSync('/usr/bin/pgrep', ['-x', 'reMarkable'])
    expect(status === 0 || status === 1).toBeTrue()
    for (const blank of [false, true]) await desktop(async ({ sheet, ink, sync }) => {
        const next = draw(original)
        const { version } = await save(sheet, next)
        if (status === 0) {
            await expect(sendSheet(sheet, version)).rejects.toThrow('Quit the reMarkable')
            if (blank) await expect(readFile(ink)).rejects.toMatchObject({ code: 'ENOENT' })
            else expect(await readFile(ink)).toEqual(original)
            expect((await openSheet(sheet)).state).toBe('draft')
            return
        }
        await sendSheet(sheet, version)
        expect(await readFile(ink)).toEqual(next)
        expect((await openSheet(sheet)).state).toBe('waiting')
        await sync()
        expect((await openSheet(sheet)).state).toBe('received')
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
    // A fresh tab can keep drawing locally while stock is indexing the first send.
    const second = await saveSheet(sheet, sent.version, { ...draft, base: sent.base })
    expect(await openSheet(sheet)).toMatchObject({ state: 'draft', indexed: false, ink: draft.ink })
    let installs = 0
    await expect(sendSheet(sheet, second.version, async () => { installs++ })).rejects.toThrow('Check sync')
    expect(installs).toBe(0)
    await sync()
    await expect(saveSheet(sheet, version, draft)).rejects.toThrow('another window')
    await expect(saveSheet(sheet, sent.version, { ...draft, base: sent.base })).rejects.toThrow('another window')
    expect(await openSheet(sheet)).toMatchObject({ state: 'draft', indexed: true, ink: draft.ink })
    await sendSheet(sheet, second.version, exchange)
    await sync()
    expect(await openSheet(sheet)).toMatchObject({ state: 'received', ink: draft.ink })
}))

test('retiring the selected page during exchange cannot report success', () => desktop(async ({ sheet, sync }) => {
    const { version } = await save(sheet)
    const path = join(sheet.root, sheet.doc + '.content')
    const prior = await readFile(path)
    await expect(sendSheet(sheet, version, async (...args) => {
        await writeFile(path, prior.toString().replace(sheet.page, randomUUID()))
        await exchange(...args)
    })).rejects.toThrow('during handoff')
    await writeFile(path, prior)
    await sync()
    expect((await openSheet(sheet)).state).toBe('review')
}))

test('an unrelated index update or metadata rewrite during exchange never disputes a delivered drawing', async () => {
    for (const crash of [false, true]) for (const file of ['.metadata', '.content', '.tree']) {
        await desktop(async ({ sheet, sync, ink }) => {
            const next = draw(original)
            const { version } = await save(sheet, next)
            const sent = sendSheet(sheet, version, async (...args) => {
                if (file === '.tree') {
                    const other = randomUUID() + '.metadata'
                    await writeFile(join(sheet.root, other), '{}')
                    await index(sheet.root, [other, sheet.doc + '.metadata', sheet.doc + '.content', sheet.doc + '/' + sheet.page + '.rm'])
                } else {
                    const path = join(sheet.root, sheet.doc + file)
                    await writeFile(path, (await readFile(path, 'utf8')) + ' ')
                }
                await exchange(...args)
                if (crash) throw Error('interrupted')
            })
            if (crash) await expect(sent).rejects.toThrow('interrupted')
            else await sent
            for (const readOnly of [true, false]) {
                expect(await openSheet(sheet, readOnly)).toMatchObject({ state: 'waiting', indexed: false, ink: next.toString('base64') })
            }
            expect(await readFile(ink)).toEqual(next)
            await sync()
            expect((await openSheet(sheet)).state).toBe('received')
        })
    }
})

test('an interrupted exchange waits for indexing and then resumes', () => desktop(async ({ sheet, sync }) => {
    const { version } = await save(sheet)
    await expect(sendSheet(sheet, version, async (...args) => {
        await sync(false)
        await exchange(...args)
        throw Error('crashed')
    })).rejects.toThrow('crashed')
    expect((await openSheet(sheet, true)).state).toBe('waiting')
    expect((await openSheet(sheet)).state).toBe('waiting')
    await sync()
    expect((await openSheet(sheet)).state).toBe('received')
    expect((await openSheet(sheet)).state).toBe('received')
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

// A desktop can keep an older pair of catalogue rows long after opening a
// notebook. Give the indexed rows distinct, deterministic millisecond times.
async function olderDescriptions(sheet: Sheet) {
    const old = new Date(Date.now() - 87 * 86400000)
    for (const ext of ['.metadata', '.content']) await utimes(join(sheet.root, sheet.doc + ext), old, old)
}

test('the first edit can be sent when only the notebook details are newer than the index', () =>
    desktop(async ({ sheet, ink, sync }) => {
        await olderDescriptions(sheet)
        await sync()
        const metadata = join(sheet.root, sheet.doc + '.metadata')
        await writeFile(metadata, JSON.stringify({ type: 'DocumentType', parent: '', visibleName: 'Renamed' }))
        const page = await openSheet(sheet)
        expect(page).toMatchObject({ state: 'original', indexed: false, canSend: true })
        const local = draw(original)
        const { version } = await save(sheet, local)
        expect(await openSheet(sheet)).toMatchObject({ state: 'draft', indexed: false, canSend: true })
        await sendSheet(sheet, version, exchange, page.base)
        expect(await readFile(ink)).toEqual(local)
        expect((await openSheet(sheet)).state).toBe('waiting')
        await sync()
        expect((await openSheet(sheet)).state).toBe('received')
    }))

test('newer notebook details cannot authorize a missing or changed page, image, ancestor or generation', async () => {
    for (const change of ['blank', 'pen', 'photo', 'ancestor', 'template', 'indexed pen']) await desktop(async ({ sheet, ink, sync }) => {
        const { root, doc, page } = sheet
        await olderDescriptions(sheet)
        const blank = change === 'blank'
        const data = blank ? undefined : await photos(sheet, ink, scene(3, 2))
        if (blank) await sync(false)
        const { version } = await save(sheet, data?.next, data?.overlay)
        const content = join(root, doc + '.content')
        const layout = JSON.parse(await readFile(content, 'utf8'))
        layout.lastOpenedPage = 0
        if (change === 'template') layout.cPages.pages[0].template = { value: 'Lines' }
        if (change === 'pen' || change === 'indexed pen') await writeFile(ink, data!.remote.serialize())
        if (change === 'indexed pen') await data!.sync()
        if (change === 'photo') await writeFile(data!.asset, otherPng)
        if (change === 'ancestor') await unlink(join(store(sheet), hash(data!.base) + '.rm'))
        await writeFile(content, JSON.stringify(layout))
        const before = blank ? undefined : await readFile(ink)
        const view = await openSheet(sheet)
        expect([change, view.canSend, view.indexed, view.merged]).toEqual([change, false, false, false])
        await expect(sendSheet(sheet, version, exchange, view.base)).rejects.toThrow()
        if (blank) await expect(readFile(ink)).rejects.toMatchObject({ code: 'ENOENT' })
        else expect(await readFile(ink)).toEqual(before!)
    }, change === 'blank')
})

test('a change to the original sheet while quitting cancels the guided send', () => desktop(async ({ sheet, ink, sync }) => {
    await olderDescriptions(sheet)
    await sync()
    const file = join(sheet.root, sheet.doc + '.content')
    const layout = JSON.parse(await readFile(file, 'utf8'))
    await writeFile(file, JSON.stringify({ ...layout, lastOpenedPage: 0 }))
    const { version } = await save(sheet)
    const view = await openSheet(sheet)
    expect(view.canSend).toBeTrue()
    const actions: string[] = []
    const app = {
        async quit() {
            actions.push('quit')
            layout.cPages.pages[0].template = { value: 'Grid' }
            await writeFile(file, JSON.stringify(layout))
            return true
        },
        async open() { actions.push('open') },
    }
    await expect(sendFromMac(sheet, version, view.base, app, exchange)).rejects.toThrow()
    expect(actions).toEqual(['quit', 'open'])
    expect(await readFile(ink)).toEqual(original)
    expect((await openSheet(sheet)).state).toBe('conflict')
}))

test('2,461 lines, one existing PNG, a projected shape and 37 new lines survive stock reading updates',
    () => desktop(async ({ sheet, ink }) => {
        await olderDescriptions(sheet)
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
        const draft = await openSheet(sheet)
        expect(draft.base).toBe(prior.base)
        expect(draft).toMatchObject({ state: 'draft', indexed: false, merged: false, version, overlay })
        expect(draft.ink).toBe(next.toString('base64'))
        expect(await readFile(join(dir, 'draft.json'))).toEqual(raw)
        const tree = await readFile(join(sheet.root, '.tree'))
        const app = { async quit() { return true }, async open() {} }
        await sendFromMac(sheet, version, draft.base, app, exchange)
        expect(draft.canSend).toBeTrue()
        expect(await readFile(ink)).toEqual(next)
        expect(await readFile(asset)).toEqual(png)
        expect(await readFile(join(sheet.root, '.tree'))).toEqual(tree)
        expect(await openSheet(sheet)).toMatchObject({ state: 'waiting', indexed: false, canSend: false })
        // Even an up-to-date ink row does not certify desktop pickup when
        // the two catalogue entries still describe the previous reading state.
        const fresh = await sync()
        const key = join(sheet.doc, sheet.page + '.rm')
        const offset = tree.indexOf(key) + key.length
        fresh.copy(tree, offset, offset, offset + 64)
        await writeFile(join(sheet.root, '.tree'), tree)
        expect(await openSheet(sheet)).toMatchObject({ state: 'waiting', indexed: false, canSend: false })
        await expect(sendSheet(sheet, version, exchange)).rejects.toThrow()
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
    expect(await openSheet(sheet)).toMatchObject({ state: 'draft', indexed: false, ink: left.toString('base64'), overlay })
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
    expect(await readFile(join(store(sheet), hash(right) + '.rm'))).toEqual(right)
    expect((await readdir(archive)).sort()).toEqual(['delivery.json', 'exchange.rm'])
    expect(await readFile(join(archive, 'exchange.rm'))).toEqual(right)
    const delivered = join(archive, 'delivery.json')
    expect(hash(await readFile(delivered))).toBe(receipt.delivery)
    await writeFile(delivered, '{}')
    expect((await openSheet(sheet)).state).toBe('review')
}))

// Vary which author sorts first and which of two coincident pens is retired.
// The first handoff has a slot collision. Both writers reuse their new slots
// after pickup, so a cached slot or a match by geometry erases the wrong pen.
for (const seed of [0, 1, 2, 3]) test(`two Mac handoffs preserve distinct pen identities, seed ${seed}`, () =>
    desktop(async ({ sheet, ink }) => {
        const { base, asset, sync } = await photos(sheet, ink)
        const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222'
        const writer = seed & 1 ? a : b, tablet = seed & 1 ? b : a
        const retire = seed & 2 ? writer : tablet
        let prior = base, first = 0, installs = 0
        for (const round of [0, 1]) {
            const local = RmDocument.parse(prior), remote = RmDocument.parse(prior)
            const left = local.appendLine(stroke(40), { authorUuid: writer }).itemId
            const right = remote.appendLine(stroke(40), { authorUuid: tablet }).itemId
            expect(left.part2).toBe(right.part2)
            expect(left.part1 === right.part1).toBe(round === 0)
            if (!round) first = left.part2
            else expect(remote.tombstone({ part1: remote.resolveAuthor(retire), part2: first })).toBeTrue()

            const draft = Buffer.from(local.serialize()), stock = Buffer.from(remote.serialize())
            const { version } = await save(sheet, draft)
            await writeFile(ink, stock)
            await sync()
            const view = await openSheet(sheet, true)
            expect(view).toMatchObject({ state: 'draft', merged: true, version })
            const joined = Buffer.from(view.ink, 'base64')
            // Only the desktop side can have an erase in this history.
            const expected = new Map([...lines(draft), ...lines(stock)])
            expect(expected.size).toBe(lines(base).size + 2 * (round + 1))
            expect(lines(joined)).toEqual(expected)
            const [photo, ...pens] = paintOrder(joined)
            expect(photo).toBe(paintOrder(base)[0]!)
            const erased = round ? retire + ':' + first : ''
            expect(pens.sort()).toEqual([...expected.keys()].filter(id => id !== erased).sort())

            const send = () => sendFromMac(sheet, version, view.base, undefined, async (...args) => {
                await exchange(...args)
                installs++
                if (!round) throw Error('interrupted after exchange')
            })
            if (!round) await expect(send()).rejects.toThrow('interrupted after exchange')
            else await send()
            expect((await openSheet(sheet, true)).state).toBe('waiting')
            await sync()
            expect(await openSheet(sheet)).toMatchObject({ state: 'received', ink: view.ink })
            await expect(send()).rejects.toThrow()
            expect(installs).toBe(round + 1)
            expect(await readFile(ink)).toEqual(joined)
            expect(await readFile(asset)).toEqual(png)
            prior = joined
        }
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
    const latest = await openSheet(sheet, true)
    expect(latest.merged).toBe(true)
    expect(lines(Buffer.from(latest.ink, 'base64'))).toEqual(new Map([...lines(next), ...lines(remote)]))
    await sendSheet(sheet, edited.version, exchange, combined.base)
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
    const { base, next, overlay, sync, asset, remote } = await photos(sheet, ink, scene(2461, 37))
    const dir = store(sheet)
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'draft.json')
    const old = Buffer.from(JSON.stringify({
        base: (await readPaper(sheet.root, sheet.doc, sheet.page)).revision,
        ink: next.toString('base64'), overlay, id: randomUUID(),
    }))
    await writeFile(file, old)
    // The desktop rewrote its catalogue, leaving the page itself alone.
    const meta = join(sheet.root, sheet.doc + '.metadata')
    await writeFile(meta, JSON.stringify({ ...JSON.parse(await readFile(meta, 'utf8')), lastOpened: '77' }))
    await sync()
    const conflict = await openSheet(sheet)
    expect(conflict).toMatchObject({
        state: 'conflict', indexed: true, unsent: true, otherOverlay: overlay,
        comparison: { local: 37, desktop: 0, shapes: 1, bound: false, canCopy: true },
    })
    await expect(sendSheet(sheet, conflict.version, exchange, conflict.base)).rejects.toThrow()
    expect(await readFile(file)).toEqual(old)
    expect(await readFile(ink)).toEqual(base)
    const copy = () => resolveDraft(sheet, conflict.version, conflict.base, 'copy')
    await writeFile(asset, otherPng)
    await sync()
    await expect(copy()).rejects.toThrow()
    await writeFile(asset, png)
    await sync()
    await copy()
    const active = await openSheet(sheet)
    expect(active).toMatchObject({ state: 'draft', ink: next.toString('base64'), overlay })
    await expect(copy()).rejects.toThrow('another window')
    expect(await readFile(ink)).toEqual(base)
    expect(await readFile(asset)).toEqual(png)
    const backups = (await readdir(dir)).filter(f => f !== 'draft.json' && f.endsWith('.json'))
    expect(backups).toHaveLength(1)
    expect(await readFile(join(dir, backups[0]!))).toEqual(old)
    await writeFile(ink, remote.serialize())
    await sync()
    await sendSheet(sheet, active.version, exchange, active.base)
    await sync()
    const joined = await openSheet(sheet)
    expect(joined).toMatchObject({ state: 'received', overlay })
    expect(lines(await readFile(ink))).toEqual(new Map([...lines(next), ...lines(Buffer.from(remote.serialize()))]))
    expect(await readFile(asset)).toEqual(png)
}))

async function legacyDraft(sheet: Sheet, data = scene(2, 1, false)) {
    const dir = store(sheet)
    await mkdir(dir, { recursive: true })
    const path = join(dir, 'draft.json')
    const raw = JSON.stringify({ base: 'f'.repeat(64), ink: data.next.toString('base64'), overlay: data.overlay })
    await writeFile(path, raw)
    return { path, raw }
}

test('a legacy redraw retains 21 retired IDs, 16 live label strokes and the original photo', () => desktop(async ({ sheet, ink }) => {
    const data = await photos(sheet, ink, scene(2461, 37))
    const draft = redrawnLabel(data.base)
    const rows = RmDocument.parse(draft.next).blocks.filter(b => b.type === 'sceneLineItem')
    expect(rows).toHaveLength(2498)
    expect(rows.slice(2461, 2482).every(b => !b.line && b.deletedLength === 1)).toBe(true)
    expect(rows.slice(2482).every(b => b.line && !b.deletedLength)).toBe(true)
    await legacyDraft(sheet, { ...data, ...draft })
    const view = await openSheet(sheet)
    expect(view.comparison).toMatchObject({ local: 16, desktop: 0, shapes: 1, canCopy: true })
    await resolveDraft(sheet, view.version, view.base, 'copy')
    const active = await openSheet(sheet)
    expect(active).toMatchObject({ state: 'draft', ink: draft.next.toString('base64'), overlay: draft.overlay })
    await sendSheet(sheet, active.version, exchange, active.base)
    await data.sync()
    expect(await openSheet(sheet)).toMatchObject({ state: 'received', overlay: draft.overlay })
    expect(await readFile(ink)).toEqual(draft.next)
    expect(await readFile(data.asset)).toEqual(png)
}))

test('a redrawn label and independent tablet edits survive Send page and reopen', async () => {
    for (const erased of [false, true]) await desktop(async ({ sheet, ink }) => {
        const data = await photos(sheet, ink, scene(erased ? 4 : 2461, 1))
        const draft = redrawnLabel(data.base)
        const { version } = await save(sheet, draft.next, draft.overlay)
        // Each device independently assigned the same author slot.
        data.remote.appendLines(Array.from({ length: 20 }, (_, i) => stroke(i + 2600)), { authorUuid: data.tablet })
        if (erased) expect(data.remote.tombstone(data.marks[0]!.itemId)).toBeTrue()
        const received = Buffer.from(data.remote.serialize())
        await writeFile(ink, received)
        await data.sync()

        const view = await openSheet(sheet)
        expect(view).toMatchObject({ state: 'draft', merged: true, overlay: draft.overlay })
        expect(await readFile(ink)).toEqual(received)
        await sendSheet(sheet, version, exchange, view.base)
        expect((await openSheet(sheet)).state).toBe('waiting')
        await data.sync()
        expect(await openSheet(sheet)).toMatchObject({ state: 'received', overlay: draft.overlay, ink: view.ink })
        const result = await readFile(ink)
        const label = paintOrder(draft.next).filter(id => id.startsWith(draft.writer + ':'))
        expect(label).toHaveLength(16)
        const expected = [...paintOrder(received), ...label]
        const actual = paintOrder(result)
        expect(actual).toHaveLength(expected.length)
        expect(new Set(actual)).toEqual(new Set(expected))
        if (!erased) expect(lines(result)).toEqual(new Map([...lines(received), ...lines(draft.next)]))
        expect(await readFile(data.asset)).toEqual(png)
    })
})

test('a rewritten return waits for its index without losing the editable label or sending twice', () => desktop(async ({ sheet, ink }) => {
    const { base, sync, asset } = await photos(sheet, ink)
    const { next, overlay, writer } = redrawnLabel(base)
    const { version } = await save(sheet, next, overlay)
    await sendSheet(sheet, version, exchange)
    await sync()
    const installed = await openSheet(sheet)
    expect(installed.state).toBe('received')

    // Stock reassigned the label's author slot and marked the matching
    // .rm row with 2, then cleared it without changing a single stroke.
    const stock = RmDocument.parse(base)
    stock.blocks.find(b => b.type === 'authorIds')!.authors.set(9, writer)
    const returned = redrawnLabel(Buffer.from(stock.serialize()), writer).next
    expect(returned).not.toEqual(next)
    expect(paintOrder(returned)).toEqual(paintOrder(next))
    await writeFile(ink, returned)
    const tree = await sync()
    const key = join(sheet.doc, sheet.page + '.rm')
    const status = tree.indexOf(key) + key.length + 44
    tree.writeUInt32BE(2, status)
    await writeFile(join(sheet.root, '.tree'), tree)
    const current = await openSheet(sheet)
    expect(current).toMatchObject({ state: 'indexing', indexed: false, overlay, ink: returned.toString('base64') })
    expect(current.comparison).toBeUndefined()
    await expect(sendSheet(sheet, current.version, exchange)).rejects.toThrow()
    await expect(saveSheet(sheet, current.version, { base: current.base, overlay, ink: current.ink })).rejects.toThrow()
    await expect(resolveDraft(sheet, current.version, current.base, 'archive')).rejects.toThrow()
    expect(await readFile(ink)).toEqual(returned)
    expect(await readFile(asset)).toEqual(png)
    // A bad digest or an unknown state isn't a verified pending return.
    for (const offset of [status - 40, status + 3]) {
        const bad = Buffer.from(tree)
        bad[offset] = bad[offset]! ^ 1
        await writeFile(join(sheet.root, '.tree'), bad)
        expect((await openSheet(sheet)).state).toBe('conflict')
    }
    await sync()
    expect(await openSheet(sheet)).toMatchObject({ state: 'received', indexed: true, overlay, version: installed.version })
}))

test('copying an older draft cannot erase desktop ink, adopt its strokes or replace a photo', async () => {
    for (const change of ['erase', 'adopt', 'replace']) await desktop(async ({ sheet, ink }) => {
        const data = await photos(sheet, ink, scene(4, 2))
        if (change === 'erase') {
            expect(data.local.tombstone(data.marks[0]!.itemId)).toBe(true)
        } else if (change === 'adopt') {
            // The shape's ink is already on the desktop. One more real
            // pen must not turn those desktop strokes into a local label.
            await writeFile(ink, data.next)
            await data.sync()
            data.local.appendLine(stroke(99), { authorUuid: data.writer })
        }
        const next = change === 'replace' ? scene(4, 2) : { ...data, next: Buffer.from(data.local.serialize()) }
        const { path, raw } = await legacyDraft(sheet, next)
        const before = await readFile(ink)
        const view = await openSheet(sheet)
        expect(view).toMatchObject({ state: 'conflict', comparison: { desktopReady: true, canCopy: false } })
        await expect(resolveDraft(sheet, view.version, view.base, 'copy')).rejects.toThrow()
        expect(await readFile(path, 'utf8')).toBe(raw)
        expect(await readFile(data.asset)).toEqual(png)
        expect(await readFile(ink)).toEqual(before)
    })
})

test('copying a legacy group or arrow keeps links among new strokes and leaves desktop items alone', async () => {
    for (const kind of ['group', 'arrow']) await desktop(async ({ sheet, ink }) => {
        const data = await photos(sheet, ink, scene(4, 3))
        const photo = data.local.blocks.find(b => b.type === 'sceneImageItem')!
        const pen = data.local.blocks.find(b => b.type === 'sceneLineItem'
            && data.local.authorTable().get(b.itemId.part1) === data.writer)!
        for (const target of [photo, data.marks[0]!, pen]) {
            if (!('itemId' in target)) throw Error('Missing native placement')
            const item = { authorUuid: data.local.authorTable().get(target.itemId.part1), clock: target.itemId.part2 }
            const link = { shapeId: 'shape:loose', item }
            const page = JSON.parse(Buffer.from(data.overlay, 'base64').toString())
            const label = page.shapes[0]!
            if (kind === 'group') label.parentId = 'shape:group'
            page.shapes.push({ ...label, shapeId: 'shape:' + kind, parentId: undefined, kind, rendered: [],
                ...kind === 'group' ? { props: {}, inkChildren: [{ ...link, index: 'a1' }] } :
                    { props: { weftArrowLinks: [{ toId: link.shapeId }] }, inkTargets: [link] },
            })
            const overlay = Buffer.from(JSON.stringify(page)).toString('base64')
            const { path, raw } = await legacyDraft(sheet, { ...data, overlay })
            const view = await openSheet(sheet)
            expect(view.comparison?.canCopy).toBe(target === pen)
            const copy = resolveDraft(sheet, view.version, view.base, 'copy')
            if (target === pen) {
                await copy
                expect(await openSheet(sheet)).toMatchObject({ state: 'draft', overlay })
            } else {
                await expect(copy).rejects.toThrow()
                expect(await readFile(path, 'utf8')).toBe(raw)
            }
            expect(await readFile(ink)).toEqual(data.base)
        }
    })
})

test('a copied shape must be newer than its last deletion to remain editable', () => desktop(async ({ sheet, ink }) => {
    const data = await photos(sheet, ink, scene(4, 2))
    for (const ts of [2, 1, 0]) {
        const page = JSON.parse(Buffer.from(data.overlay, 'base64').toString())
        const label = page.shapes[0]
        page.tombstones = { [label.shapeId]: { ts, actor: label.version.actor } }
        const overlay = Buffer.from(JSON.stringify(page)).toString('base64')
        const { path, raw } = await legacyDraft(sheet, { ...data, overlay })
        const view = await openSheet(sheet)
        expect(view.comparison?.canCopy).toBe(ts < label.version.ts)
        const copy = resolveDraft(sheet, view.version, view.base, 'copy')
        if (ts < label.version.ts) {
            await copy
            expect(await openSheet(sheet)).toMatchObject({ state: 'draft', overlay })
        } else {
            await expect(copy).rejects.toThrow()
            expect(await readFile(path, 'utf8')).toBe(raw)
        }
    }
}))

test('an incomplete or changed desktop photo cannot retire a legacy draft', () => desktop(async ({ sheet, ink }) => {
    const data = await photos(sheet, ink)
    const { path, raw } = await legacyDraft(sheet, data)
    const reviewed = await openSheet(sheet)
    expect(reviewed).toMatchObject({ state: 'conflict', indexed: true, missingAssets: false, comparison: { desktopReady: true } })
    await unlink(data.asset)
    const missing = await openSheet(sheet)
    expect(missing).toMatchObject({ state: 'conflict', indexed: false, missingAssets: true, comparison: { desktopReady: false } })
    for (const { version, base } of [reviewed, missing]) {
        await expect(resolveDraft(sheet, version, base, 'archive')).rejects.toThrow()
        expect(await readFile(path, 'utf8')).toBe(raw)
    }
    await writeFile(data.asset, png)
    await data.sync(false)
    expect(await openSheet(sheet)).toMatchObject({ base: reviewed.base, indexed: false, missingAssets: false })
    await expect(resolveDraft(sheet, reviewed.version, reviewed.base, 'archive')).rejects.toThrow()
    await writeFile(data.asset, otherPng)
    await data.sync()
    const replacement = await openSheet(sheet)
    expect(replacement.indexed).toBe(true)
    await expect(resolveDraft(sheet, reviewed.version, reviewed.base, 'archive')).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe(raw)
    await resolveDraft(sheet, replacement.version, replacement.base, 'archive')
    expect((await openSheet(sheet)).state).toBe('original')
}))

test('a missing PDF is not a verified blank, even on an indexed page with no native ink', () => desktop(async ({ sheet }) => {
    const { doc, page, root } = sheet
    const pdf = join(root, doc + '.pdf')
    await writeFile(join(root, doc + '.content'), JSON.stringify({
        fileType: 'pdf', formatVersion: 2, originalPageCount: 1,
        cPages: { pages: [{ id: page, idx: { value: 'aa' }, redir: { value: 0 } }] },
    }))
    await writeFile(pdf, onePagePdf())
    await index(root, [doc + '.metadata', doc + '.content', doc + '.pdf'])
    const { path, raw } = await legacyDraft(sheet)
    const reviewed = await openSheet(sheet)
    expect(reviewed).toMatchObject({ state: 'conflict', indexed: true, ink: '' })
    await unlink(pdf)
    const missing = await openSheet(sheet)
    expect(missing).toMatchObject({ state: 'conflict', indexed: false, ink: '', comparison: { desktopReady: false } })
    for (const { version, base } of [reviewed, missing]) {
        await expect(resolveDraft(sheet, version, base, 'archive')).rejects.toThrow()
        expect(await readFile(path, 'utf8')).toBe(raw)
    }
}, true))

test('only an indexed blank in the reviewed generation can replace the active draft', () => desktop(async ({ sheet, sync }) => {
    const { path, raw } = await legacyDraft(sheet)
    const blank = await openSheet(sheet)
    expect(blank).toMatchObject({ state: 'conflict', indexed: true, ink: '', missingAssets: false, comparison: { desktopReady: true } })
    const layout = join(sheet.root, sheet.doc + '.content')
    const content = JSON.parse(await readFile(layout, 'utf8'))
    content.cPages.pages[0].template = { value: 'Dots' }
    await writeFile(layout, JSON.stringify(content))
    await sync(false)
    const hidden = await openSheet(sheet)
    expect(hidden).toMatchObject({ indexed: true, comparison: { desktopReady: false } })
    await expect(resolveDraft(sheet, hidden.version, hidden.base, 'archive')).rejects.toThrow('full desktop page')
    content.cPages.pages[0].template = { value: 'Blank' }
    content.cPages.pages[0].generation = 2
    await writeFile(layout, JSON.stringify(content))
    await sync(false)
    await expect(resolveDraft(sheet, blank.version, blank.base, 'archive')).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe(raw)
    const current = await openSheet(sheet)
    await resolveDraft(sheet, current.version, current.base, 'archive')
    expect((await openSheet(sheet)).state).toBe('original')
}, true))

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
        version: hash(draft), previous: hash(original), archive, receipt: hash(await readFile(join(sheet.root, '.tree'))), context: prior.context, outcome: 'prepared',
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
            const state = fault === 'none' ? 'received' : fault === 'unindexed' ? 'waiting' : 'review'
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
    expect(await readFile(ink)).toEqual(right)
    const latest = await openSheet(sheet, true)
    expect(latest).toMatchObject({ state: 'draft', merged: true, overlay })
    expect(lines(Buffer.from(latest.ink, 'base64'))).toEqual(new Map([...lines(left), ...lines(right)]))
    await sendSheet(sheet, version, exchange, received.base)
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
    expect(await openSheet(sheet)).toMatchObject({ state: 'draft', indexed: false, ink: local.toString('base64') })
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
    expect(await detachedDraft(sheet)).toEqual({ ink: local.toString('base64'), overlay: '', version, focus: undefined })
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

test('the indexed return after a crash can already include a pen or an erasure', async () => {
    for (const rebase of [false, true]) for (const erase of [false, true]) await desktop(async ({ sheet, ink }) => {
        const { next, remote, overlay, sync, asset } = await photos(sheet, ink, scene(4, 2))
        const { version } = await save(sheet, next, overlay)
        if (rebase) {
            await writeFile(ink, remote.serialize())
            await sync()
        }
        const reviewed = await openSheet(sheet)
        const installed = Buffer.from(reviewed.ink, 'base64')
        await expect(sendSheet(sheet, version, async (...args) => {
            await exchange(...args)
            throw Error('power loss')
        }, reviewed.base)).rejects.toThrow('power loss')
        const pen = RmDocument.parse(await readFile(ink))
        if (erase) expect(pen.tombstone(pen.blocks.find(b => b.type === 'sceneLineItem')!.itemId)).toBeTrue()
        const returned = erase ? Buffer.from(pen.serialize()) : draw(installed)
        expect(desktop_edit(installed, returned)).toBeTrue()
        await writeFile(ink, returned)
        const record = async () => JSON.parse(await readFile(join(store(sheet), 'handoff.json'), 'utf8'))
        if (rebase) {
            // A stale index at the first restart must not poison later pickups.
            expect((await openSheet(sheet)).state).not.toBe('received')
            expect((await record()).outcome).toBe('prepared')
        }
        await sync()
        for (const readOnly of [true, false, false]) {
            expect(await openSheet(sheet, readOnly)).toMatchObject({
                state: 'received', ink: returned.toString('base64'), overlay: reviewed.overlay,
            })
            expect((await record()).outcome).toBe(readOnly ? 'prepared' : 'installed')
        }
        expect(await readFile(asset)).toEqual(png)
        expect(await readFile(ink)).toEqual(returned)
    })
})

test('app state, filing, pen selection and page position do not compete with ink', () => desktop(async ({ sheet, ink }) => {
    const { root, doc, page } = sheet
    const { next, remote, overlay, sync } = await photos(sheet, ink)
    const folder = randomUUID()
    await writeFile(join(root, folder + '.metadata'), JSON.stringify({ type: 'CollectionType', parent: '', visibleName: 'Other' }))
    const { version } = await save(sheet, next, overlay)
    const draft = await openSheet(sheet)
    const meta = join(root, doc + '.metadata'), content = join(root, doc + '.content')
    const m = JSON.parse(await readFile(meta, 'utf8')), c = JSON.parse(await readFile(content, 'utf8'))
    const row = c.cPages.pages[0]
    for (const [object, key, value] of [
        [m, 'parent', folder], [m, 'modified', false], [m, 'metadatamodified', false], [m, 'synced', true],
        [m, 'deleted', false], [c, 'pageTags', [{ name: 'lab', pageId: page, timestamp: 10 }]],
        [c, 'tags', [{ name: 'lab', timestamp: 10 }]], [c, 'coverPageNumber', 0], [c, 'sizeInBytes', '3000'],
        [c, 'extraMetadata', { LastPen: 'Finelinerv2', LastFinelinerv2Size: '1' }],
        [row, 'idx', { value: 'bb' }], [row, 'modifed', '55'],
        [c.cPages, 'uuids', [{ first: randomUUID(), second: 1 }]],
        [row, 'scrollTime', { value: '56', timestamp: '1:2' }],
        [row, 'verticalScroll', { value: 0.25, timestamp: '1:3' }],
    ] as const) {
        object[key] = value
        await writeFile(meta, JSON.stringify(m))
        await writeFile(content, JSON.stringify(c))
        await sync()
        const view = await openSheet(sheet)
        expect([key, view.state, view.base]).toEqual([key, 'draft', draft.base])
        expect(view.overlay).toBe(overlay)
    }
    await writeFile(ink, remote.serialize())
    await sync()
    const merged = await openSheet(sheet)
    expect(merged).toMatchObject({ state: 'draft', merged: true })
    await sendSheet(sheet, version, exchange, merged.base)
    await sync()
    const returned = await openSheet(sheet)
    expect(returned).toMatchObject({ state: 'received', ink: merged.ink, overlay: merged.overlay })
    expect(lines(await readFile(ink)).size).toBe(4)
    expect(JSON.parse(await readFile(meta, 'utf8'))).toEqual(m)
    expect(JSON.parse(await readFile(content, 'utf8'))).toEqual(c)
}))

test('an ambiguous template is not a blank desktop preview', () => desktop(async ({ sheet }) => {
    const { doc, root } = sheet
    const { raw, path } = await legacyDraft(sheet)
    const sidecar = doc + '.pagedata'
    await writeFile(join(root, sidecar), 'Dots\nBlank\n')
    await index(root, [doc + '.metadata', doc + '.content', sidecar])
    const view = await openSheet(sheet)
    expect(view.comparison?.desktopReady).toBeFalse()
    await expect(resolveDraft(sheet, view.version, view.base, 'archive')).rejects.toThrow()
    expect(await readFile(path, 'utf8')).toBe(raw)
}, true))

test('overlay-only saves after pickup do not ask to send unchanged ink', async () => {
    for (const release of [false, true]) await desktop(async ({ sheet, ink }) => {
        const { local, next, overlay, sync } = await photos(sheet, ink)
        await sendSheet(sheet, (await save(sheet, next, overlay)).version, exchange)
        await sync()
        const data = JSON.parse(Buffer.from(overlay, 'base64').toString())
        const shapeId = data.shapes[0].shapeId
        const version = { ts: 2, actor: 'a' }
        applyOps(local, data, [release ? { type: 'release-shape', shapeId, version } :
            { type: 'set-opacity', shapeId, version, opacity: 0.6 }], { authorUuid: randomUUID() })
        const encoded = Buffer.from(JSON.stringify(data)).toString('base64')
        const edited = Buffer.from(local.serialize())
        expect(edited).toEqual(next)
        const saved = await save(sheet, edited, encoded)
        expect(saved).toMatchObject({ state: 'received' })
        expect(await openSheet(sheet)).toMatchObject({ state: 'received', overlay: encoded, version: saved.version })
        expect(await readFile(ink)).toEqual(next)
        const pen = await save(sheet, draw(edited), encoded)
        expect(pen).toMatchObject({ state: 'draft' })
    })
})

test('a stock photo edit can precede send or return with the tablet pen', async () => {
    for (const change of ['move', 'erase', 'add']) for (const returning of [false, true]) await desktop(async ({ sheet, ink }) => {
        const { root, doc, page } = sheet
        const { next, base, authorUuid, name, overlay, asset, sync } = await photos(sheet, ink, scene(3, 2))
        const { version } = await save(sheet, next, overlay)
        if (returning) {
            await sendSheet(sheet, version, exchange)
            await sync()
        }
        const remote = RmDocument.parse(returning ? next : base)
        const item = { authorUuid, clock: remote.blocks.find(b => b.type === 'sceneImageItem')!.itemId.part2 }
        const vertices = [25,20,0,0,145,20,1,0,145,110,1,1,25,110,0,1]
        const assetUuid = randomUUID(), filename = assetUuid + '.png'
        const stock = randomUUID()
        applyOps(remote, { shapes: [] }, [change === 'erase' ? { type: 'remove-ink', items: [item] } :
            change === 'move' ? { type: 'move-image', item, vertices } :
                { type: 'insert-image', assetUuid, filename, vertices }], { authorUuid: stock })
        remote.appendLine(stroke(101), { authorUuid: stock })
        const live = Buffer.from(remote.serialize())
        await writeFile(ink, live)
        const files = [doc + '.metadata', doc + '.content', join(doc, page + '.rm'), join(doc, page, name)]
        if (change === 'add') {
            await writeFile(join(root, doc, page, filename), otherPng)
            files.push(join(doc, page, filename))
        }
        await index(root, files)
        const view = await openSheet(sheet)
        expect([change, returning, view.state]).toEqual([change, returning, returning ? 'received' : 'draft'])
        expect(view.overlay).toBe(overlay)
        const merged = Buffer.from(view.ink, 'base64')
        expect(lines(merged)).toEqual(new Map([...lines(next), ...lines(live)]))
        const frames = (bytes: Buffer) => RmDocument.parse(bytes).blocks.filter(b =>
            b.type === 'sceneImageInfo' || b.type === 'sceneImageItem')
        expect(frames(merged)).toEqual(frames(live))
        if (!returning) {
            await sendSheet(sheet, version, exchange, view.base)
            await index(root, files)
        }
        expect(await readFile(ink)).toEqual(merged)
        expect(await readFile(asset)).toEqual(png)
        if (change === 'add') expect(await readFile(join(root, doc, page, filename))).toEqual(otherPng)
        expect(await openSheet(sheet)).toMatchObject({ state: 'received', overlay, ink: view.ink })
    })
})

test('a stale desktop index keeps the draft editable and never supplies merge input', () => desktop(async ({ sheet, ink, sync }) => {
    const first = draw(original), incoming = draw(original)
    const saved = await save(sheet, first)
    const initial = await openSheet(sheet)
    await writeFile(ink, incoming)
    const stale = await openSheet(sheet)
    expect(stale).toMatchObject({ state: 'draft', base: initial.base, indexed: false, ink: first.toString('base64') })
    const later = draw(first)
    const { version } = await saveSheet(sheet, saved.version, { base: stale.base, ink: later.toString('base64'), overlay: '' })
    await expect(sendSheet(sheet, version, exchange, stale.base)).rejects.toThrow('Check sync')
    expect(await readFile(ink)).toEqual(incoming)
    await sync()
    await sendSheet(sheet, version, exchange, stale.base)
    expect(lines(await readFile(ink))).toEqual(new Map([...lines(later), ...lines(incoming)]))
    await sync()
    expect((await openSheet(sheet)).state).toBe('received')
}))

test('guided send removes the previous label and strokes, keeps the photo and waits for a real index', () =>
    desktop(async ({ sheet, ink }) => {
        const { next, overlay, local, sync, asset } = await photos(sheet, ink, scene(12, 37))
        await sendSheet(sheet, (await save(sheet, next, overlay)).version, exchange)
        await sync()
        expect((await openSheet(sheet)).state).toBe('received')

        const shapes = JSON.parse(Buffer.from(overlay, 'base64').toString())
        applyOps(local, shapes, [{ type: 'remove-shape', shapeId: 'shape:label', version: { ts: 2, actor: 'a' } }],
            { authorUuid: randomUUID() })
        for (const b of local.blocks.filter(b => b.type === 'sceneLineItem').slice(12, 48))
            if (b.type === 'sceneLineItem') expect(local.tombstone(b.itemId)).toBeTrue()
        const edited = Buffer.from(local.serialize())
        const removed = Buffer.from(JSON.stringify(shapes)).toString('base64')
        const { version } = await save(sheet, edited, removed)
        const { base } = await openSheet(sheet)
        const steps: string[] = []
        const app = {
            async quit() { steps.push('quit'); return true },
            async open() { steps.push('open') },
        }
        const install: typeof exchange = async (...args) => { steps.push('swap'); await exchange(...args) }
        await expect(sendFromMac(sheet, version, 'wrong', app, install)).rejects.toThrow()
        expect(steps).toEqual([])
        expect(await sendFromMac(sheet, version, base, app, install)).toEqual({ opened: true })
        expect(steps).toEqual(['quit', 'swap', 'open'])
        expect(await readFile(ink)).toEqual(edited)
        const { archive } = JSON.parse(await readFile(join(store(sheet), 'handoff.json'), 'utf8'))
        expect(await readFile(join(store(sheet), archive, 'exchange.rm'))).toEqual(next)
        expect((await openSheet(sheet)).state).toBe('waiting')
        await sync()
        expect(await openSheet(sheet)).toMatchObject({ state: 'received', ink: edited.toString('base64'), overlay: removed })
        expect(await readFile(asset)).toEqual(png)
        await expect(sendFromMac(sheet, version, base, app, install)).rejects.toThrow()
        expect(steps).toHaveLength(3)
    }))

test('guided send survives a cancelled quit, a late save and a failed launch', async () => {
    for (const scenario of ['cancel', 'edit', 'launch', 'race', 'manual']) await desktop(async ({ sheet, ink, sync }) => {
        const draft = draw(original), other = draw(draft)
        const { version } = await save(sheet, draft)
        const { base } = await openSheet(sheet)
        const steps: string[] = []
        const app = {
            async quit() {
                steps.push('quit')
                if (scenario === 'cancel') throw Error('cancelled')
                if (scenario === 'edit') await save(sheet, other)
                return scenario !== 'launch'
            },
            async open() {
                steps.push('open')
                if (scenario === 'launch') throw Error('unavailable')
            },
        }
        const install: typeof exchange = async (...args) => {
            steps.push('swap')
            if (scenario === 'race') await writeFile(ink, other)
            await exchange(...args)
        }
        const attempt = sendFromMac(sheet, version, base, scenario === 'manual' ? undefined : app, install)
        if (scenario === 'cancel' || scenario === 'edit') {
            await expect(attempt).rejects.toThrow()
            expect(steps).toEqual(scenario === 'cancel' ? ['quit'] : ['quit', 'open'])
            expect(await readFile(ink)).toEqual(original)
            expect((await openSheet(sheet)).ink).toBe((scenario === 'edit' ? other : draft).toString('base64'))
        } else if (scenario === 'race') {
            await expect(attempt).rejects.toThrow('Keep reMarkable closed')
            expect(steps).toEqual(['quit', 'swap'])
            expect((await openSheet(sheet)).state).toBe('review')
        } else {
            expect(await attempt).toEqual({ opened: false })
            expect(steps).toEqual(scenario === 'manual' ? ['swap'] : ['quit', 'swap', 'open'])
            expect((await openSheet(sheet)).state).toBe('waiting')
            await sync()
            expect((await openSheet(sheet)).ink).toBe(draft.toString('base64'))
        }
    })
})

test('two tabs cannot restart the desktop during the same send', () => desktop(async ({ sheet }) => {
    const { version } = await save(sheet)
    const { base } = await openSheet(sheet)
    let attempts = 0
    const app = {
        async quit() {
            attempts++
            if (attempts === 1) await expect(sendFromMac(sheet, version, base, app, exchange)).rejects.toThrow('already sending')
            return true
        },
        async open() {},
    }
    await sendFromMac(sheet, version, base, app, exchange)
    expect(attempts).toBe(1)
}))
