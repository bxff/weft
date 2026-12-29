import { addInkGroup } from '../../fixtures/text-group'
import { applyOps } from '../../packages/sync-engine/src/apply-ops'
import { RefResolver } from '../../packages/sync-engine/src/refs'
import { flowSeeds } from '../../scripts/flow-seeds'
import { typedPageFlow } from '../../packages/rm-format/test/typed-page-flow'
import { nativePage, widthPage } from '../../packages/rm-format/test/column-fixtures'
import { beforeAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import init, { Blobs, ClientLog, EditSet, guest_ink, merge_scene, new_catalogue, Vault } from '../target/revisions/weft_revisions.js'
import {
    createRootText, crdtId, deleteText, insertFormatCode, insertText, planFormatEdits, linearizeRootText, lww, Pen, PenColor, RmDocument, rootTextCharPositions,
    setParagraphStyle, ParagraphStyle, uuidToBytesLE, type Line, type SceneLineItemBlock,
} from '../../packages/rm-format/src/index'

beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

const tablet = 'a0000000-0000-4000-a000-000000000001'
const relay = 'b0000000-0000-4000-a000-000000000002'
const owner = 'c0000000-0000-4000-a000-000000000003'

const line = (x: number): Line => ({
    kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, timestamp: crdtId(0, 0), moveId: null,
    thicknessScale: 2, startingLength: 0, points: [{ x, y: 0, speed: 0, width: 20, direction: 0, pressure: 128 }],
})

const live = (doc: RmDocument) => doc.blocks.filter((block): block is SceneLineItemBlock =>
    block.type === 'sceneLineItem' && block.deletedLength === 0)

function branches(initial = RmDocument.empty(owner)) {
    const base = initial.serialize()
    return { base, local: RmDocument.parse(base), head: RmDocument.parse(base) }
}

const inkKey = owner + '/ink'
const overlayKey = owner + '/overlay'

test('Undo and copy keep native pen samples through signed delivery and a resumed checkpoint', () => {
    for (const min of [0, 1]) for (const current of [1, 2]) for (const tool of [12, 13, 14, 15, 16, 17, 18, 21, 23]) {
        const initial = RmDocument.empty(owner)
        const fraction = current === 1 ? 0.875 : 0
        const stroke = initial.appendLine({
            ...line(0), tool, points: Array.from({ length: 3 }, (_, i) => ({
                x: i * 7.078125, y: i * 5.1328125, speed: 70 + i + fraction,
                direction: 10 + i + fraction, pressure: 80 + i + fraction, width: 15 + i + fraction,
            })),
        }, { authorUuid: owner })
        stroke.version = { min, current }
        using vault = new Vault(uuidToBytesLE(owner), Vault.generate_key())
        using main = new ClientLog(vault)
        using cold = new ClientLog(vault)
        using resumed = new ClientLog(vault)
        using blobs = new Blobs()
        const history: string[] = []
        const seed = () => Buffer.from(Vault.generate_key()).toString('hex')
        const save = (before: Uint8Array | undefined, doc: RmDocument) => {
            const edit = new EditSet()
            edit.put(inkKey, before, doc.serialize())
            const writer = { seed: seed(), seq: 1, previous: [0, 0], now: history.length + 1, generation: 0, kind: 'edit' }
            const outgoing = main.prepare(JSON.stringify(writer), edit, '')
            const signed = outgoing.save()
            using data = outgoing.blobs()
            for (const id of data.ids()) blobs.add(id, data.take(id))
            expect(main.receive(signed, blobs)).toBeTrue()
            history.push(signed)
            return main.read('', inkKey, blobs)!
        }
        const first = save(undefined, initial)
        const doc = RmDocument.parse(first)
        const original = live(doc)[0]!
        const source = original.line!
        const item = new RefResolver(doc).toRef(original.itemId)!
        applyOps(doc, { shapes: [] }, [{ type: 'remove-ink', items: [item] }], { authorUuid: tablet })
        let bytes = save(first, doc)
        const snapshot = main.checkpoint(seed(), 0)
        const id = JSON.parse(snapshot.info()).id
        using parts = snapshot.blobs()
        resumed.resume(id, parts)
        for (const type of ['restore-ink', 'copy-ink'] as const) {
            const page = RmDocument.parse(bytes)
            const ref = type === 'restore-ink' ? item : new RefResolver(page).toRef(live(page)[0]!.itemId)!
            applyOps(page, { shapes: [] }, [{ type, item: ref, source, argb: min ? 0x808000ff : undefined }], { authorUuid: relay })
            bytes = save(bytes, page)
            for (const mark of live(RmDocument.parse(bytes))) {
                expect(mark.version.current).toBe(current)
                expect(mark.line).toEqual({ ...source, timestamp: mark.itemId })
            }
        }
        const drag = RmDocument.parse(bytes)
        const refs = new RefResolver(drag)
        const items = live(drag).map(mark => ({
            ref: refs.toRef(mark.itemId)!, points: source.points, translation: { x: 2, y: 0 },
        }))
        applyOps(drag, { shapes: [] }, [{ type: 'transform-ink', items }], { authorUuid: relay })
        bytes = save(bytes, drag)
        for (const signed of history.slice(2).reverse()) expect(resumed.receive(signed, blobs)).toBeTrue()
        for (const signed of history.reverse()) {
            expect(cold.receive(signed, blobs)).toBeTrue()
            expect(cold.receive(signed, blobs)).toBeFalse()
        }
        for (const replica of [main, cold, resumed]) {
            expect(replica.pending()).toEqual([])
            expect(replica.read('', inkKey, blobs)).toEqual(bytes)
        }
        const marks = live(RmDocument.parse(bytes))
        expect(marks).toHaveLength(2)
        for (const mark of marks) {
            expect(mark.version.current).toBe(current)
            expect(mark.line!.points).toEqual(source.points.map(p => ({ ...p, x: p.x + 2 })))
            expect(mark.line!.tool).toBe(tool)
            expect(mark.extraValueData.length > 0).toBe(min === 1)
        }
    }
})

test('signed replay and checkpoint resume preserve every byte of untouched tablet pages', () => {
    using vault = new Vault(uuidToBytesLE(owner), Vault.generate_key())
    using captured = new ClientLog(vault)
    using replayed = new ClientLog(vault)
    using resumed = new ClientLog(vault)
    const batch = new EditSet()
    const pages = ['ferrari-bridge-real-page', 'ferrari-poc-append-history', 'ferrari-text-sizes-numbered',
        'ferrari-xochitl-rewritten-merge', 'mako-p1'].map(name => {
        const raw = readFileSync(new URL('../../fixtures/' + name + '.rm', import.meta.url))
        const key = crypto.randomUUID() + '/ink'
        batch.put(key, undefined, raw)
        return { name, key, hash: Bun.SHA256.hash(raw, 'hex') }
    })
    const seed = () => Buffer.from(Vault.generate_key()).toString('hex')
    const reservation = { seed: seed(), seq: 1, previous: [0, 0], now: 1, generation: 0, kind: 'edit' }
    const outgoing = captured.prepare(JSON.stringify(reservation), batch, '')
    const save = outgoing.save(), pin = JSON.parse(save).commitment
    using objects = outgoing.blobs()
    expect(captured.receive(save, objects)).toBe(true)
    expect(replayed.receive(save, objects)).toBe(true)
    const report = captured.agreement(seed(), 0)
    const snapshot = captured.checkpoint(seed(), 0), id = JSON.parse(snapshot.info()).id
    using parts = snapshot.blobs()
    resumed.resume(id, parts)
    for (const log of [captured, replayed, resumed]) {
        expect(log.compare(report)).toBe('equal')
        for (const { name, key, hash } of pages)
            expect(Bun.SHA256.hash(log.read(pin, key, objects)!, 'hex'), name).toBe(hash)
    }
})

for (const seed of flowSeeds(6)) test(`signed typed page keeps every character across edits and replay, seed ${seed}`, () => {
    using vault = new Vault(uuidToBytesLE(owner), Vault.generate_key())
    using log = new ClientLog(vault)
    using blobs = new Blobs()
    const history: string[] = []
    typedPageFlow(seed, (before, after, step) => {
        const batch = new EditSet()
        batch.put(inkKey, before, after)
        const writer = Bun.SHA256.hash(`typed/${seed}/${step}`, 'hex')
        const reservation = { seed: writer, seq: 1, previous: [0, 0], now: step + 1, generation: 0, kind: 'edit' }
        const outgoing = log.prepare(JSON.stringify(reservation), batch, '')
        const save = outgoing.save()
        using data = outgoing.blobs()
        for (const id of data.ids()) blobs.add(id, data.take(id))
        expect(log.receive(save, blobs)).toBeTrue()
        history.push(save)
        expect(log.pending()).toEqual([])
        return log.read('', inkKey, blobs)!
    })
    using cold = new ClientLog(vault)
    for (const save of history.reverse()) expect(cold.receive(save, blobs)).toBeTrue()
    expect(cold.pending()).toEqual([])
    expect(cold.state_hash()).toBe(log.state_hash())
    expect(cold.read('', inkKey, blobs)).toEqual(log.read('', inkKey, blobs))
})

// Use the native log for the entire branch lifetime. The checkpoint and
// the shuffled replay each receive the same signed saves as the live Main.
for (const seed of flowSeeds(6)) test(`branch edits converge after repeated publication and checkpoint replay, seed ${seed}`, () => {
    let state = Math.imul(seed, 0x9e3779b1), writer = 0
    const random = (limit: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return Math.floor(state / 2 ** 32 * limit)
    }
    const key = () => Bun.SHA256.hash(`branches/${seed}/${writer++}`, 'hex')
    using vault = new Vault(uuidToBytesLE(owner), Vault.generate_key())
    using fork = new Vault(uuidToBytesLE(relay), Vault.generate_key())
    using main = new ClientLog(vault)
    using draft = new ClientLog(fork)
    using audience = new Vault(uuidToBytesLE(tablet), Vault.generate_key())
    using shared = new ClientLog(audience)
    const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
    const [, content] = JSON.parse(new TextDecoder().decode(new_catalogue(encode({
        name: 'Notebook', parent: '', createdTime: 1, orientation: 'portrait', pages: [{ id: owner }],
    }))))
    using blobs = new Blobs()
    const history: string[] = []
    const sign = (log: ClientLog, batch: EditSet, kind: string) => {
        const reservation = { seed: key(), seq: 1, previous: [0, 0], now: 1 + random(40), generation: 0, kind }
        const outgoing = log.prepare(JSON.stringify(reservation), batch, '')
        const save = outgoing.save()
        using data = outgoing.blobs()
        for (const id of data.ids()) blobs.add(id, data.take(id))
        return save
    }
    const apply = (log: ClientLog, save: string) => {
        expect(log.receive(save, blobs)).toBeTrue()
        if (log === main) history.push(save)
    }
    const expected = new Set<number>()
    const draw = (log: ClientLog, authorUuid: string, erase = false) => {
        const before = log.read('', inkKey, blobs)
        const doc = before ? RmDocument.parse(before) : RmDocument.empty(owner)
        if (erase) {
            const lines = live(doc)
            const mark = lines[random(lines.length)]!
            expected.delete(mark.line!.points[0]!.x)
            doc.tombstone(mark.itemId)
        }
        const x = 20 * writer + random(19)
        expected.add(x)
        doc.appendLine(line(x), { authorUuid })
        const batch = new EditSet()
        if (!before) batch.put('content', undefined, encode(content))
        batch.put(inkKey, before, doc.serialize())
        return sign(log, batch, 'edit')
    }
    const visible = (log: ClientLog) => {
        expect(log.held()).toBeFalse()
        expect(log.pending()).toEqual([])
        const doc = RmDocument.parse(log.read('', inkKey, blobs)!)
        const xs = [...doc.tree().walk()].flatMap(([, item]) => item.kind === 'line' ? [item.points[0]!.x] : [])
        expect(xs.toSorted((a, b) => a - b)).toEqual([...expected].sort((a, b) => a - b))
        return xs
    }
    apply(main, draw(main, owner))
    apply(main, draw(main, owner))
    const checkpoint = main.checkpoint(key(), 0), id = JSON.parse(checkpoint.info()).id
    using parts = checkpoint.blobs()
    using resumed = new ClientLog(vault)
    resumed.resume(id, parts)
    expect(resumed.reduced()).toBeTrue()
    const cut = history.length
    expect(resumed.state_hash()).toBe(main.state_hash())
    apply(draft, sign(draft, main.fork(''), 'branch'))
    draft.link(main)
    const transfer = (to: ClientLog, from: ClientLog) => {
        const batch = new EditSet()
        to.include(batch, from, '', from === shared, blobs)
        expect(batch.is_empty()).toBeFalse()
        apply(to, sign(to, batch, from === shared ? 'guest' : to === main ? 'merge' : 'update'))
        using repeated = new EditSet()
        to.include(repeated, from, '', from === shared, blobs)
        expect(repeated.is_empty()).toBeTrue()
    }
    const project = () => {
        const batch = new EditSet()
        batch.put('content', shared.read('', 'content', blobs), encode(content))
        batch.put(inkKey, shared.read('', inkKey, blobs), guest_ink(draft.read('', inkKey, blobs)!))
        if (batch.is_empty() && draft.current_projection(shared)) { batch.free(); return }
        draft.projection(batch)
        apply(shared, sign(shared, batch, 'project'))
    }
    const rounds = 1 + random(3)
    for (let i = 0; i < rounds; i++) {
        // Neither writer has seen the other save. Both may edit around
        // the same tombstone while the branch adds an independent line.
        const pair = [draw(main, owner, !!random(2)), draw(main, tablet)]
        if (random(2)) pair.reverse()
        apply(draft, draw(draft, relay, !!random(2)))
        for (const save of pair) apply(main, save)
        const [first, second] = random(2) ? [draft, main] as const : [main, draft] as const
        transfer(first, second)
        transfer(second, first)
        expect(visible(draft)).toEqual(visible(main))
        project()
        const count = shared.count()
        project()
        expect(shared.count()).toBe(count)
        expect(visible(shared)).toEqual(visible(draft))
        apply(shared, draw(shared, 'd0000000-0000-4000-a000-000000000004'))
        expect(draft.guest_edits(shared, '')).toHaveLength(1)
        transfer(draft, shared)
        expect(draft.guest_edits(shared, '')).toEqual([])
        transfer(main, draft)
        expect(visible(shared)).toEqual(visible(main))
    }
    using cold = new ClientLog(vault)
    for (const log of [cold, resumed]) {
        const saves = history.slice(log === cold ? 0 : cut)
        while (saves.length) {
            const [save] = saves.splice(random(saves.length), 1)
            expect(log.receive(save!, blobs)).toBeTrue()
            expect(log.receive(save!, blobs)).toBeFalse()
        }
        expect(log.count()).toBe(history.length)
        expect(log.tag()).toBe(main.tag())
        expect(log.state_hash()).toBe(main.state_hash())
        expect(visible(log)).toEqual(visible(main))
    }
})

// Each edit starts from the same observed page. Prepare both saves before
// receiving either one so they cannot accidentally observe one another.
function replay(base: Uint8Array, edits: RmDocument[], overlay?: Uint8Array, resume = false) {
    using vault = new Vault(uuidToBytesLE(owner), Vault.generate_key())
    using log = new ClientLog(vault)
    using blobs = new Blobs()
    const prepare = (before: Uint8Array | undefined, after: Uint8Array) => {
        const batch = new EditSet()
        batch.put(inkKey, before, after)
        if (!before && overlay) batch.put(overlayKey, undefined, overlay)
        const seed = Buffer.from(Vault.generate_key()).toString('hex')
        const reservation = { seed, seq: 1, previous: [0, 0], now: 1, generation: 0, kind: 'edit' }
        const outgoing = log.prepare(JSON.stringify(reservation), batch, '')
        const save = outgoing.save()
        using data = outgoing.blobs()
        for (const id of data.ids()) blobs.add(id, data.take(id))
        return save
    }
    expect(log.receive(prepare(undefined, base), blobs)).toBe(true)
    const saves = edits.map(edit => prepare(base, edit.serialize()))
    using reverse = log.copy()
    for (const save of saves) expect(log.receive(save, blobs)).toBe(true)
    for (const save of saves.reverse()) expect(reverse.receive(save, blobs)).toBe(true)
    const pending = log.pending()
    expect(reverse.pending()).toEqual(pending)
    if (pending.length) return { pending }
    expect(reverse.state_hash()).toBe(log.state_hash())
    const page = RmDocument.parse(log.read('', inkKey, blobs)!)
    const shapes = log.read('', overlayKey, blobs)
    let checkpoint: Uint8Array | undefined
    if (resume) {
        const snapshot = reverse.checkpoint(Buffer.from(Vault.generate_key()).toString('hex'), 0)
        const id = JSON.parse(snapshot.info()).id
        using parts = snapshot.blobs()
        using restored = new ClientLog(vault)
        restored.resume(id, parts)
        expect(restored.state_hash()).toBe(log.state_hash())
        checkpoint = restored.read('', inkKey, blobs)
    }
    return { pending, page, checkpoint, shapes: shapes && JSON.parse(new TextDecoder().decode(shapes)) }
}

function resolve(base: Uint8Array, local: RmDocument, head: RmDocument, observed = true, assets: string[] = []) {
    return merge_scene(base, local.serialize(), head.serialize(), observed, assets)
}

function merge(base: Uint8Array, local: RmDocument, head: RmDocument) {
    return RmDocument.parse(resolve(base, local, head)!)
}

test('portable authors preserve simultaneous ink and repeat without changing bytes', () => {
    const { base, local, head } = branches()
    const remoteLine = head.appendLine(line(20), { authorUuid: relay })
    const tabletLine = local.appendLine(line(30), { authorUuid: tablet })
    expect(tabletLine.itemId).toEqual(remoteLine.itemId)

    const merged = merge(base, local, head)
    expect(live(merged).map(block => [merged.authorTable().get(block.itemId.part1), block.line!.points[0]!.x]))
        .toEqual([[relay, 20], [tablet, 30]])
    expect(merge(base, local, merged).serialize()).toEqual(merged.serialize())
})

test('a stale omission never erases relay ink and a stale copy cannot resurrect a head tombstone', () => {
    const initial = RmDocument.empty(owner)
    const erased = initial.appendLine(line(10), { authorUuid: owner })
    const omitted = initial.appendLine(line(11), { authorUuid: owner })
    const { base, local, head } = branches(initial)
    local.blocks.splice(local.blocks.findIndex(block => 'itemId' in block && block.itemId.part2 === omitted.itemId.part2), 1)
    local.appendLine(line(30), { authorUuid: tablet })
    head.tombstone(erased.itemId)
    head.appendLine(line(20), { authorUuid: relay })

    const merged = merge(base, local, head)
    expect(live(merged).map(block => block.line!.points[0]!.x)).toEqual([11, 20, 30])
    expect(merged.findLineItem(erased.itemId)?.deletedLength).toBe(1)
    const saved = replay(base, [local, head]).page!
    // The stale writer saw only the first stroke. Its new pen still
    // follows that tombstone, alongside the omitted second stroke.
    const marks = (doc: RmDocument) => [...doc.tree().walk()]
        .flatMap(([, item]) => item.kind === 'line' ? [item.points[0]!.x] : [])
    expect(marks(saved)).toEqual([30, 11, 20])
    expect(marks(saved)).toEqual(marks(merged))
})

test('an appended stroke keeps its origin when either writer undoes the preceding stroke', () => {
    for (const background of ['plain', 'text', 'layer']) {
        const d = RmDocument.empty(owner)
        if (background === 'layer') d.createLayer('Overlay', { authorUuid: owner })
        if (background === 'text') {
            createRootText(d)
            insertText(d, null, 'base', { authorUuid: owner })
        }
        const before = d.serialize()
        const pen = d.appendLine(line(10), { authorUuid: owner })
        const base = d.serialize()
        d.appendLine(line(20), { authorUuid: relay })
        const after = d.serialize()
        for (const [left, right] of [[after, before], [before, after]] as const) {
            const merged = RmDocument.parse(merge_scene(base, left, right, false, [])!)
            expect(live(merged).map(b => b.line!.points[0]!.x)).toEqual([20])
            expect(merged.findLineItem(pen.itemId)?.deletedLength).toBe(1)
        }
    }
})

test('a missing layer declaration cannot prove a physical undo', () => {
    const draft = RmDocument.empty(owner)
    const live = RmDocument.parse(draft.serialize())
    live.appendLine(line(10), { authorUuid: owner })
    const base = live.serialize()
    live.appendLine(line(20), { authorUuid: relay })
    draft.blocks.splice(draft.blocks.findIndex(b => b.type === 'sceneTree'), 1)
    expect(resolve(base, draft, live, false)).toBeUndefined()
})

test('explicit scene erase preserves the original placement and a concurrent head addition', () => {
    const initial = RmDocument.empty(owner)
    const prior = initial.appendLine(line(10), { authorUuid: owner })
    const { base, local, head } = branches(initial)
    const index = local.blocks.findIndex(block => block.type === 'sceneLineItem')
    local.blocks[index] = {
        type: 'sceneTombstoneItem', version: { min: 0, current: 1 }, parentId: prior.parentId, itemId: prior.itemId,
        leftId: crdtId(0, 0), rightId: crdtId(0, 0), deletedLength: 1,
        extraData: new Uint8Array(), extraValueData: new Uint8Array(),
    }
    head.appendLine(line(20), { authorUuid: relay })
    const merged = merge(base, local, head)
    expect(live(merged).map(block => block.line!.points[0]!.x)).toEqual([20])
    const tombstone = merged.blocks.find(block => block.type === 'sceneTombstoneItem')
    expect(tombstone?.leftId).toEqual(prior.leftId)
    expect(merge(base, local, merged).serialize()).toEqual(merged.serialize())
})

test('new layers and independent visible registers retain their native author and group structure', () => {
    const initial = RmDocument.empty(owner)
    const layer = initial.defaultLayerId()!
    const { base, local, head } = branches(initial)
    const newLayer = local.createLayer('Tablet notes', { authorUuid: tablet })
    local.appendLine(line(30), { authorUuid: tablet, parentId: newLayer })
    head.setLayerVisible(layer, false, { authorUuid: relay })
    head.appendLine(line(20), { authorUuid: relay })
    const merged = merge(base, local, head)
    expect(merged.layers().map(({ label, visible }) => [label, visible]))
        .toEqual([['Layer 1', false], ['Tablet notes', true]])
    expect([...merged.tree().walk()].filter(([, item]) => item.kind === 'line')).toHaveLength(2)
})

test('formatting follows the Paper Pro reader across signed replay and checkpoint restore', () => {
    for (const code of [1, 3]) for (const endpoint of ['missing left', 'missing right', 'deleted', 'end', 'future left', 'future right']) {
        const initial = RmDocument.empty(owner)
        createRootText(initial)
        const row = (clock: number, left: number, right: number, value: string | number | null, deletedLength = 0) => ({
            itemId: crdtId(1, clock), leftId: crdtId(left ? 1 : 0, left), rightId: crdtId(right ? 1 : 0, right), value, deletedLength,
        })
        const items = initial.rootTextBlock!.textItems
        // 990 is the second clock of the deleted run. It is still an anchor.
        if (endpoint === 'deleted') items.push(row(989, 0, 0, null, 2))
        items.push(row(1000, 0, 0, 'A'),
            row(1010, endpoint === 'missing left' ? 990 : endpoint === 'future left' ? 1100 : 0, 1000, code),
            row(1011, 1000, endpoint === 'missing right' || endpoint === 'deleted' ? 990 : endpoint === 'future right' ? 1100 : 0, code + 1))
        const { base, local, head } = branches(initial)
        // On Paper Pro 3.29.1.0 both references to the absent 990 kept A
        // styled, just like the tombstone. Later absent clocks did not.
        const check = (doc: RmDocument, stored: boolean) => {
            // Replay emits a snapshot in display order. The same tablet
            // kept a forward reference inactive in the chronological input
            // and styled A in the resulting open, A, close snapshot.
            expect(!!doc.rootTextBlock!.storedTextOrder).toBe(stored)
            const active = stored || !endpoint.startsWith('future')
            const expected = { bold: active && code === 1, italic: active && code === 3 }
            const text = doc.rootTextBlock!.text
            expect(linearizeRootText(text)[0]!.spans).toEqual([{ text: 'A', ...expected }])
            expect(planFormatEdits(text, [expected])).toEqual({ deleteIds: [], inserts: [] })
        }
        check(local, false)
        local.appendLine(line(20), { authorUuid: tablet })
        head.appendLine(line(40), { authorUuid: relay })
        check(replay(base, [local]).page!, true)
        const { page, checkpoint } = replay(base, [local, head], undefined, true)
        check(page!, true)
        check(RmDocument.parse(checkpoint!, { readOnly: true }), true)
    }
})

test('signed saves keep peer insertions and formatting on the same side of a split literal', () => {
    const zero = crdtId(0, 0)
    const row = (itemId: typeof zero, leftId: typeof zero, rightId: typeof zero, value: string | number) =>
        ({ itemId, leftId, rightId, value, deletedLength: 0 })
    const display = (doc: RmDocument) => {
        const text = doc.rootTextBlock!.text
        const authors = doc.authorTable()
        return {
            spans: linearizeRootText(text).map(p => p.spans),
            ids: rootTextCharPositions(text, { includeSurrogateTails: true })
                .map(({ id, paragraphIndex, offset, deleted, displayOnly }) =>
                    [authors.get(id.part1), id.part2, paragraphIndex, offset, deleted, displayOnly]),
        }
    }
    for (const prefix of ['A', 'ab🖋']) for (const tail of ['B', '\n']) {
        for (const mode of ['split', 'gap', 'bounded', 'insertion', 'format', 'signature', 'reciprocal']) {
            const initial = RmDocument.empty(relay)
            createRootText(initial)
            const peer = initial.resolveAuthor(tablet)
            const rows = initial.rootTextBlock!.textItems
            const bound = mode === 'bounded' ? crdtId(1, 80) : zero
            if (bound !== zero) rows.push(row(bound, zero, zero, 'Z'))
            const start = crdtId(1, 100), last = crdtId(1, 99 + prefix.length)
            const suffix = crdtId(1, last.part2 + (mode === 'gap' ? 2 : 1))
            const reciprocal = mode === 'reciprocal'
            rows.push(row(start, zero, reciprocal ? suffix : bound, prefix), row(suffix, last, bound, tail))
            if (reciprocal) rows.push(row(crdtId(1, suffix.part2 + 1), suffix, zero, 'C'))
            const signature = mode === 'signature'
                ? RmDocument.parse(nativePage('\uFEFF' + prefix)).rootTextBlock!.textItems[0]!.valueWire! : undefined
            if (signature) rows[0]!.valueWire = signature
            if (mode === 'format') {
                rows.push(row(crdtId(peer, 300), last, crdtId(1, 200), 1), row(crdtId(peer, 301), suffix, zero, 2))
            } else {
                rows.push(row(crdtId(peer, 300), reciprocal ? suffix : last, mode === 'insertion' ? suffix : zero, 'X'))
            }
            const { base, local, head } = branches(initial)
            const expected = display(local)
            if (reciprocal) {
                // The prefix was already a separate wire record naming
                // its future neighbor. The tablet suppresses that record.
                expect(expected.ids.every(([, clock]) => clock !== start.part2)).toBeTrue()
            }
            local.appendLine(line(20), { authorUuid: owner })
            head.appendLine(line(40), { authorUuid: relay })
            for (const overlay of [undefined, new TextEncoder().encode('{"shapes":[]}')]) {
                const { page, checkpoint } = replay(base, [local, head], overlay, true)
                expect(display(page!), mode).toEqual(expected)
                expect(display(RmDocument.parse(checkpoint!)), mode).toEqual(expected)
                expect(live(page!)).toHaveLength(2)
                if (signature) expect(page!.rootTextBlock!.textItems[0]!.valueWire).toEqual(signature)
            }
            const remove = prefix.length === 1 ? suffix : start
            for (const op of ['type', 'erase']) {
                const edited = RmDocument.parse(base)
                if (op === 'type') insertText(edited, null, '!', { authorUuid: owner })
                else deleteText(edited, [reciprocal ? crdtId(peer, 300) : remove])
                const wanted = display(edited)
                for (const docs of [[edited], [edited, head]]) {
                    const result = replay(base, docs, undefined, true)
                    if (reciprocal) {
                        for (const saved of [result.page!, RmDocument.parse(result.checkpoint!)]) {
                            const block = saved.rootTextBlock!
                            expect(block.storedTextOrder).toBeFalsy()
                            const original = block.textItems.find(row => row.itemId.part2 === start.part2)!
                            expect(original.value).toBe(prefix)
                            expect(original.rightId.part2).toBe(suffix.part2)
                        }
                    }
                    expect(display(result.page!), mode + op).toEqual(wanted)
                    expect(display(RmDocument.parse(result.checkpoint!)), mode + op).toEqual(wanted)
                }
            }
            if (mode === 'split' || mode === 'gap') {
                const unknown = RmDocument.parse(base)
                unknown.rootTextBlock!.extraData = Uint8Array.of(0x64, 1, 0, 0, 0)
                const input = unknown.serialize()
                unknown.appendLine(line(20), { authorUuid: owner })
                if (mode === 'split') {
                    expect(() => replay(input, [unknown])).toThrow('Cannot preserve text order')
                } else {
                    expect(display(replay(input, [unknown]).page!)).toEqual(display(local))
                }
            }
        }
    }
})

test('a peer first seen in the signed edit stays after a split newline', () => {
    const zero = crdtId(0, 0)
    for (const count of [-1, 0, 1, 2, 3, 4, 5]) {
        const initial = RmDocument.empty(relay)
        const a = crdtId(1, 100), end = crdtId(1, 101), peer = crdtId(initial.resolveAuthor(tablet), 302)
        const rows = [
            { itemId: a, leftId: zero, rightId: zero, value: 'A', deletedLength: 0 },
            { itemId: end, leftId: a, rightId: zero, value: '\n', deletedLength: 0 },
            { itemId: crdtId(1, 102), leftId: end, rightId: zero, value: 'C', deletedLength: 0 },
            { itemId: crdtId(1, 103), leftId: crdtId(1, 102), rightId: zero, value: 'D', deletedLength: 0 },
            { itemId: peer, leftId: a, rightId: zero, value: 'X', deletedLength: 0 },
        ]
        if (count >= 0) {
            createRootText(initial)
            initial.rootTextBlock!.textItems.push(...rows.slice(0, count))
        }
        const { base, local } = branches(initial)
        if (count < 0) createRootText(local)
        local.rootTextBlock!.textItems.push(...rows.slice(Math.max(count, 0)))
        const group = addInkGroup(local, owner)
        const stamp = (offset: number) => crdtId(group.nodeId.part1, group.nodeId.part2 + offset)
        group.anchorId = lww(stamp(2), peer)
        group.anchorType = lww(stamp(3), 2)
        group.anchorThreshold = lww(stamp(4), 0)
        group.anchorOriginX = lww(stamp(5), 0)
        local.appendLine(line(10), { authorUuid: owner, parentId: group.nodeId })
        for (const overlay of [undefined, new TextEncoder().encode('{"shapes":[]}')]) {
            expect(replay(base, [RmDocument.parse(base)], overlay, true).checkpoint).toEqual(base)
            const { page, checkpoint } = replay(base, [local], overlay, true)
            for (const saved of [page!, RmDocument.parse(checkpoint!)]) {
                const text = saved.rootTextBlock!.text
                // A signed continuation can use reciprocal links internally.
                // A saved chronological page cannot expose those links.
                expect(saved.rootTextBlock!.textItems.every(row => row.rightId.part2 < row.itemId.part2)).toBeTrue()
                expect(linearizeRootText(text).map(p => p.spans.map(s => s.text).join(''))).toEqual(['A', 'CDX'])
                const mark = live(saved)[0]!
                const node = saved.blocks.find(b => b.type === 'treeNode' && b.anchorId)
                if (node?.type !== 'treeNode') throw Error('Missing text anchor')
                expect(mark.parentId).toEqual(node.nodeId)
                expect(node.anchorId!.value).toEqual(rootTextCharPositions(text).at(-1)!.id)
                expect(saved.authorTable().get(node.anchorId!.value.part1)).toBe(tablet)
                expect(node.anchorId!.value.part2).toBe(peer.part2)
            }
        }
    }
})

test('an empty text record keeps its wire ID without becoming a peer insertion target', () => {
    const zero = crdtId(0, 0)
    for (const kind of ['empty', 'absent', 'signature', 'deleted', 'missing', 'adjacent', 'snapshot']) {
        const doc = RmDocument.empty(relay)
        createRootText(doc)
        const peer = doc.resolveAuthor(tablet)
        const rows = doc.rootTextBlock!.textItems
        const row = (clock: number, left: number, value: string | null, author = 1) => ({
            itemId: crdtId(author, clock), leftId: left ? crdtId(1, left) : zero, rightId: zero,
            value, deletedLength: 0,
        })
        rows.push(row(100, 0, 'A'))
        const marker: typeof rows[number] = row(101, 100, kind === 'absent' || kind === 'deleted' ? null : '')
        if (kind === 'signature') marker.valueWire = RmDocument.parse(nativePage('\uFEFF')).rootTextBlock!.textItems[0]!.valueWire!
        if (kind === 'deleted') marker.deletedLength = 1
        if (kind !== 'missing') rows.push(marker)
        if (kind === 'adjacent') rows.push(row(102, 101, null))
        const target = kind === 'adjacent' ? 102 : 101
        const x = row(360, target, 'X', peer)
        if (kind === 'snapshot') rows.push(x)
        rows.push(row(target + 1, target, 'C'), row(target + 2, target + 1, 'D'))
        if (kind !== 'snapshot') rows.push(x)
        const { base, local, head } = branches(doc)
        const text = (d: RmDocument) => linearizeRootText(d.rootTextBlock!.text)[0]!.spans.map(s => s.text).join('')
        // A deleted character still supplies an origin. A live zero-length
        // string does not. A stored snapshot already fixes the position.
        const expected = kind === 'deleted' || kind === 'snapshot' ? 'AXCD' : 'XACD'
        expect(text(local), kind).toBe(expected)
        head.appendLine(line(20), { authorUuid: relay })
        const check = (edits: RmDocument[], wanted: string) => {
            const { page, checkpoint } = replay(base, edits, undefined, true)
            for (const saved of [page!, RmDocument.parse(checkpoint!)]) {
                expect(text(saved), kind).toBe(wanted)
                const item = saved.rootTextBlock!.textItems.find(r => r.itemId.part2 === 101)
                expect(item?.value).toBe(kind === 'missing' ? undefined : marker.value)
                expect(item?.valueWire).toEqual(marker.valueWire)
            }
        }
        check([head], expected)
        if (kind === 'empty' || kind === 'absent') {
            insertText(local, null, 'Q', { authorUuid: owner })
            check([local, head], 'QXACD')
        }
    }
})

test('a concurrent paragraph break keeps the peer’s ink on the same line after a checkpoint', () => {
    const visible = (doc: RmDocument) => linearizeRootText(doc.rootTextBlock!.text)
        .map(p => p.spans.map(s => s.text).join(''))
    for (const prefix of ['AB', 'a😀', 'a\u0301', 'A\uFEFF']) {
        const initial = RmDocument.empty(relay)
        createRootText(initial)
        insertText(initial, null, prefix, { authorUuid: relay })
        const last = rootTextCharPositions(initial.rootTextBlock!.text).at(-1)!.id
        const { base, local, head } = branches(initial)
        insertText(local, last, '\n', { authorUuid: relay })
        // The peer's pen advances its clock before it types at the same gap.
        head.appendLine(line(20), { authorUuid: tablet })
        const x = insertText(head, last, 'X', { authorUuid: tablet })
        const expected = [prefix, 'X']
        expect(visible(merge(base, local, head))).toEqual(expected)
        expect(visible(merge(base, head, local))).toEqual(expected)
        const group = addInkGroup(head, owner)
        const stamp = (i: number) => crdtId(group.nodeId.part1, group.nodeId.part2 + i)
        group.anchorId = lww(stamp(2), x)
        group.anchorType = lww(stamp(3), 2)
        group.anchorThreshold = lww(stamp(4), 0)
        group.anchorOriginX = lww(stamp(5), 0)
        head.appendLine(line(10), { authorUuid: owner, parentId: group.nodeId })
        for (const overlay of [undefined, new TextEncoder().encode('{"shapes":[]}')]) {
            const { page, checkpoint } = replay(base, [local, head], overlay, true)
            const reopened = RmDocument.parse(checkpoint!)
            const { base: next, local: pen } = branches(reopened)
            pen.appendLine(line(50), { authorUuid: relay })
            for (const doc of [page!, reopened, replay(next, [pen], overlay, true).page!]) {
                expect(visible(doc)).toEqual(expected)
                const node = doc.blocks.find(b => b.type === 'treeNode' && b.anchorId)
                if (node?.type !== 'treeNode') throw Error('Missing text anchor')
                expect(node.anchorId!.value).toEqual(rootTextCharPositions(doc.rootTextBlock!.text).at(-1)!.id)
                expect(node.anchorId!.value.part2).toBe(x.part2)
                expect(doc.authorTable().get(node.anchorId!.value.part1)).toBe(tablet)
                expect(live(doc).find(p => p.line!.points[0]!.x === 10)!.parentId).toEqual(node.nodeId)
            }
        }
    }
})

test('a one-letter append and the next pen do not resend a long native literal', () => {
    function sizes(length: number) {
        using vault = new Vault(uuidToBytesLE(owner), Vault.generate_key())
        using log = new ClientLog(vault)
        using blobs = new Blobs()
        const prepare = (prior: Uint8Array | undefined, input: Uint8Array) => {
            const edit = new EditSet()
            edit.put(inkKey, prior, input)
            const seed = Buffer.from(Vault.generate_key()).toString('hex')
            const writer = { seed, seq: 1, previous: [0, 0], now: 1, generation: 0, kind: 'edit' }
            const signed = log.prepare(JSON.stringify(writer), edit, '')
            const save = signed.save()
            let bytes = save.length
            using parts = signed.blobs()
            for (const id of parts.ids()) {
                const data = parts.take(id)
                bytes += data.length
                blobs.add(id, data)
            }
            return { save, bytes }
        }
        const receive = (packet: ReturnType<typeof prepare>) => {
            expect(log.receive(packet.save, blobs)).toBeTrue()
            expect(log.pending()).toEqual([])
        }
        const doc = RmDocument.empty(relay)
        createRootText(doc)
        const zero = crdtId(0, 0)
        let seed = 5, value = ''
        for (let i = 0; i < length; i++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
            value += String.fromCharCode(65 + (seed >>> 27))
        }
        const rows = doc.rootTextBlock!.textItems
        rows.push({ itemId: crdtId(1, 100), leftId: zero, rightId: zero, value, deletedLength: 0 })
        const base = doc.serialize()
        receive(prepare(undefined, base))
        const leftId = crdtId(1, 99 + length)
        rows.push({ itemId: crdtId(1, 100 + length), leftId, rightId: zero, value: 'B', deletedLength: 0 })
        const peer = RmDocument.parse(base)
        const x = crdtId(peer.resolveAuthor(tablet), 102 + length)
        peer.rootTextBlock!.textItems.push({ itemId: x, leftId, rightId: zero, value: 'X', deletedLength: 0 })
        const append = prepare(base, doc.serialize()), remote = prepare(base, peer.serialize())
        receive(append)
        receive(remote)
        const before = log.read('', inkKey, blobs)!
        const next = RmDocument.parse(before)
        next.appendLine(line(20), { authorUuid: owner })
        const pen = prepare(before, next.serialize())
        receive(pen)
        const saved = RmDocument.parse(log.read('', inkKey, blobs)!)
        expect(saved.rootTextBlock!.textItems.map(r => r.value).join('')).toBe(value + 'BX')
        return { append: append.bytes, pen: pen.bytes }
    }
    // Allow for variable-length clocks in the signed frames.
    const short = sizes(64), long = sizes(32768)
    expect(long.append).toBeLessThan(short.append + 128)
    expect(long.pen).toBeLessThan(short.pen + 128)
})

test('concurrent root text additions retain the original clocks and implicit character history', () => {
    const initial = RmDocument.empty(owner)
    createRootText(initial)
    const anchor = insertText(initial, null, 'base', { authorUuid: owner })
    const { base, local, head } = branches(initial)
    const a = insertText(local, crdtId(anchor.part1, anchor.part2 + 3), ' tablet', { authorUuid: tablet })
    const b = insertText(head, crdtId(anchor.part1, anchor.part2 + 3), ' relay', { authorUuid: relay })
    const merged = merge(base, local, head)
    expect(merged.rootTextBlock!.textItems.map(item => [merged.authorTable().get(item.itemId.part1), item.itemId.part2]))
        .toEqual([[owner, anchor.part2], [tablet, a.part2], [relay, b.part2]])
    const text = linearizeRootText(merged.rootTextBlock!.text)[0]!.spans.map(span => span.text).join('')
    expect(text).toStartWith('base')
    expect(text).toContain('tablet')
    expect(text).toContain('relay')
    expect(merge(base, local, merged).serialize()).toEqual(merged.serialize())
})

test('a split prefix keeps its display order when a peer appends text', () => {
    const initial = RmDocument.empty(owner)
    createRootText(initial)
    const start = insertText(initial, null, 'Start', { authorUuid: owner })
    const { base, local, head } = branches(initial)
    const first = insertText(local, null, 'AB', { authorUuid: tablet })
    deleteText(local, [first])
    insertText(head, crdtId(start.part1, start.part2 + 4), 'ABC', { authorUuid: relay })
    for (const result of [merge(base, local, head), merge(base, head, local)]) {
        expect(linearizeRootText(result.rootTextBlock!.text)[0]!.spans.map(s => s.text).join('')).toBe('BStartABC')
        expect(merge(base, local, result).serialize()).toEqual(result.serialize())
    }
})

test('two offline deletions can split the same native text at different character IDs', () => {
    const doc = RmDocument.empty(owner)
    createRootText(doc)
    insertText(doc, null, 'ab🖋def', { authorUuid: owner })
    const ids = rootTextCharPositions(doc.rootTextBlock!.text).map(c => c.id)
    const { base, local, head } = branches(doc)
    deleteText(local, [ids[1]!])
    deleteText(head, [ids[4]!])
    const check = (saved: RmDocument) => {
        const text = saved.rootTextBlock!.text
        expect(saved.rootTextBlock!.textItems.every(row => row.rightId.part2 === 0)).toBeTrue()
        expect(linearizeRootText(text)[0]!.spans.map(s => s.text).join('')).toBe('a🖋df')
        expect(rootTextCharPositions(text).map(c => c.id)).toEqual(ids)
        expect(rootTextCharPositions(text).filter(c => c.deleted).map(c => c.id)).toEqual([ids[1]!, ids[4]!])
    }
    check(replay(base, [local, head]).page!)
    for (const [a, b] of [[local, head], [head, local]] as const) {
        const saved = merge(base, a, b)
        check(saved)
        expect(merge(base, a, saved).serialize()).toEqual(saved.serialize())
    }
})

test('editing one of two concurrent text runs keeps the other in place after reopening', () => {
    const doc = RmDocument.empty(owner)
    createRootText(doc)
    const anchor = insertText(doc, null, 'B', { authorUuid: owner })
    const base = doc.serialize()
    const x = RmDocument.parse(base)
    const a = RmDocument.parse(base)
    insertText(x, anchor, 'XY', { authorUuid: relay })
    insertText(a, anchor, 'ab', { authorUuid: tablet })
    // Both runs follow the same clock. The native UUID tie-break puts
    // the tablet's pair first regardless of the incoming author's slot.
    const merged = merge(base, x, a)
    const text = (page: RmDocument) => linearizeRootText(page.rootTextBlock!.text)[0]!.spans.map(span => span.text).join('')
    expect(text(merged)).toBe('BabXY')
    expect(text(merge(base, a, x))).toBe('BabXY')
    expect(text(replay(base, [a, x]).page!)).toBe('BabXY')
    const ids = rootTextCharPositions(merged.rootTextBlock!.text).map(c => c.id)
    const bold = RmDocument.parse(merged.serialize())
    insertFormatCode(bold, null, 1, { authorUuid: relay })
    insertFormatCode(bold, ids[4]!, 2, { authorUuid: relay })
    expect(linearizeRootText(RmDocument.parse(bold.serialize()).rootTextBlock!.text)[0]!.spans)
        .toEqual([{ text: 'BabXY', bold: true, italic: false }])

    const front = RmDocument.parse(merged.serialize())
    const trimmed = RmDocument.parse(merged.serialize())
    deleteText(trimmed, [ids[4]!])
    expect(text(RmDocument.parse(trimmed.serialize()))).toBe('BabX')
    insertText(merged, ids[1]!, '+', { authorUuid: tablet })
    expect(text(merged)).toBe('Ba+bXY')
    expect(text(RmDocument.parse(merged.serialize()))).toBe('Ba+bXY')
    const prefix = insertText(front, null, 'QR', { authorUuid: tablet })
    deleteText(front, [crdtId(prefix.part1, prefix.part2 + 1)])
    expect(text(RmDocument.parse(front.serialize()))).toBe('QBabXY')
})

test('a real tablet page retains opaque metadata and old tombstone ranges under concurrent adds', () => {
    const base = new Uint8Array(readFileSync(new URL('../../fixtures/ferrari-bridge-real-page.rm', import.meta.url)))
    const local = RmDocument.parse(base)
    const head = RmDocument.parse(base)
    const oldBlocks = head.blocks.length
    // Choose two UUIDs after this page's original author in native byte
    // order to keep the existing slot intact for exact metadata comparison.
    local.appendLine(line(30), { authorUuid: 'a00000fe-0000-4000-a000-000000000001' })
    head.appendLine(line(20), { authorUuid: 'b00000fd-0000-4000-a000-000000000002' })
    const merged = merge(base, local, head)
    expect(merged.blocks.filter(block => block.type === 'authorIds')).toHaveLength(1)
    expect(merged.blocks.filter(block => block.type !== 'authorIds').slice(0, oldBlocks - 1))
        .toEqual(head.blocks.filter(block => block.type !== 'authorIds').slice(0, oldBlocks - 1))
    expect(live(merged).slice(-2).map(block => block.line!.points[0]!.x)).toEqual([20, 30])
    expect(replay(base, [local, head]).page!.serialize()).toEqual(merged.serialize())
})

test('reused operation IDs, changed opaque bytes, and truncated pages fail closed', () => {
    const { base, local, head } = branches()
    local.appendLine(line(10), { authorUuid: tablet })
    head.appendLine(line(20), { authorUuid: tablet })
    expect(resolve(base, local, head)).toBeUndefined()
    expect(replay(base, [local, head]).pending).toContain(inkKey)
    expect(merge_scene(base, local.serialize().subarray(0, -1), head.serialize(), true, [])).toBeUndefined()
    local.blocks.splice(-1, 1, {
        type: 'raw', blockType: 255, version: { min: 1, current: 1 },
        extraData: new Uint8Array(), data: Uint8Array.of(42), parseError: null,
    })
    expect(resolve(base, local, head)).toBeUndefined()
    expect(replay(base, [local, head]).pending).toContain(inkKey)
})

test('a carried-through checkpoint tombstone does not erase a later head restoration', () => {
    const initial = RmDocument.empty(owner)
    const stroke = initial.appendLine(line(10), { authorUuid: owner })
    const head = RmDocument.parse(initial.serialize())
    initial.tombstone(stroke.itemId)
    const base = initial.serialize()
    const local = RmDocument.parse(base)
    local.appendLine(line(30), { authorUuid: tablet })
    expect(live(merge(base, local, head)).map(block => block.line!.points[0]!.x)).toEqual([10, 30])
})

test('an unmatched tablet erase cannot delete a live head-only identity', () => {
    const { base, local, head } = branches()
    const tabletLine = local.appendLine(line(10), { authorUuid: owner })
    local.tombstone(tabletLine.itemId)
    head.appendLine(line(20), { authorUuid: owner })
    expect(resolve(base, local, head)).toBeUndefined()
})

test('an explicit native erase range deletes the matched base strokes and keeps each origin', () => {
    const initial = RmDocument.empty(owner)
    const first = initial.appendLine(line(10), { authorUuid: owner })
    const second = initial.appendLine(line(11), { authorUuid: owner })
    const { base, local, head } = branches(initial)
    local.tombstone(first.itemId)
    local.findLineItem(first.itemId)!.deletedLength = 2
    local.blocks.pop()
    head.appendLine(line(20), { authorUuid: relay })
    const merged = merge(base, local, head)
    expect(live(merged).map(block => block.line!.points[0]!.x)).toEqual([20])
    expect(merged.findLineItem(first.itemId)?.deletedLength).toBe(1)
    expect(merged.findLineItem(second.itemId)?.leftId).toEqual(first.itemId)
    expect(merge(base, local, merged).serialize()).toEqual(merged.serialize())
})

test('nested erase records survive new strokes only while unchanged in all three files', () => {
    const initial = RmDocument.empty(owner)
    const erase = (x: number) => {
        const row = initial.appendLine(line(x), { authorUuid: owner })
        initial.tombstone(row.itemId)
        return row
    }
    const outer = erase(10), inner = erase(11), last = erase(12)
    outer.deletedLength = 3
    const { base, local, head } = branches(initial)
    local.appendLine(line(20), { authorUuid: tablet })
    head.appendLine(line(30), { authorUuid: relay })
    for (const [a, b] of [[local, head], [head, local]] as const) {
        for (const mirror of [true, false]) {
            const merged = RmDocument.parse(resolve(base, a, b, mirror)!)
            expect(live(merged).length).toBe(2)
            for (const row of [outer, inner, last]) expect(merged.findLineItem(row.itemId)).toEqual(row)
            expect(resolve(base, a, merged, mirror)).toEqual(merged.serialize())
        }
    }
    const changed = local.findLineItem(inner.itemId)!
    changed.deletedLength = 4
    expect(resolve(base, local, head)).toBeUndefined()
    changed.deletedLength = 1
    changed.leftId = crdtId(0, 0)
    expect(resolve(base, head, local)).toBeUndefined()
    local.blocks.splice(local.blocks.indexOf(changed), 1)
    expect(resolve(base, local, head, false)).toBeUndefined()

    // The two inner erases cross, even though the outer erase contains both.
    outer.deletedLength = 8
    inner.deletedLength = 3
    last.deletedLength = 4
    const bad = branches(initial)
    bad.local.appendLine(line(20), { authorUuid: tablet })
    expect(resolve(bad.base, bad.local, bad.head)).toBeUndefined()
})

test('new pens preserve an older erase spanning a root layer membership', () => {
    const initial = RmDocument.empty(owner)
    const parentId = initial.defaultLayerId()!
    const erase = initial.appendLine(line(1), { authorUuid: owner, parentId })
    initial.tombstone(erase.itemId)
    initial.createLayer('Second', { authorUuid: owner })
    const anchor = initial.appendLine(line(2), { authorUuid: owner, parentId })
    initial.tombstone(anchor.itemId)
    erase.deletedLength = anchor.itemId.part2 - erase.itemId.part2
    anchor.leftId = crdtId(erase.itemId.part1, anchor.itemId.part2 - 1)
    const { base, local, head } = branches(initial)
    const pen = local.appendLine(line(20), { authorUuid: tablet, parentId })
    head.appendLine(line(30), { authorUuid: relay, parentId })
    for (const [a, b] of [[local, head], [head, local]] as const) {
        const merged = merge(base, a, b)
        expect(live(merged)).toHaveLength(2)
        expect(merged.layers()).toEqual(initial.layers())
        for (const row of [erase, anchor]) expect(merged.findLineItem(row.itemId)).toEqual(row)
        expect(resolve(base, a, merged, false)).toEqual(merged.serialize())
    }
    // A second append must preserve browser ownership of the first pen.
    const project = (source: RmDocument, authorUuid: string, clock: number) => {
        const overlay = { shapes: [{
            shapeId: 'shape:pen', kind: 'draw-native', props: {}, state: 'live', x: 0, y: 0, rotation: 0,
            renderRevision: 'rev', version: { ts: 1, actor: tablet },
            rendered: [{ partKey: 'whole', contentHash: 'hash', items: [{ authorUuid, clock }] }],
        }] }
        const before = source.serialize()
        const after = RmDocument.parse(before)
        after.appendLine(line(40), { authorUuid: relay, parentId })
        const result = replay(before, [after], new TextEncoder().encode(JSON.stringify(overlay)))
        return { ...result, overlay }
    }
    const bound = project(local, tablet, pen.itemId.part2)
    expect(bound.pending).toEqual([])
    expect(bound.shapes).toEqual(bound.overlay)
    expect(live(bound.page!).map(row => row.line!.points[0]!.x)).toEqual([20, 40])
    // An erase only covers clocks from the same author in that layer.
    const covered = RmDocument.parse(local.serialize())
    const sameAuthor = covered.appendLine(line(50), { authorUuid: owner, parentId })
    covered.findLineItem(erase.itemId)!.deletedLength = sameAuthor.itemId.part2 - erase.itemId.part2 + 1
    expect(() => project(covered, owner, sameAuthor.itemId.part2)).toThrow('Page needs an earlier edit or an updated reader')
    const nearby = RmDocument.parse(local.serialize())
    nearby.findLineItem(erase.itemId)!.deletedLength += 2
    // The old interior tombstone carries the same implicit predecessor.
    // Keeping or omitting it cannot detach a different author's pen.
    const nested = project(nearby, tablet, pen.itemId.part2)
    expect(nested.pending).toEqual([])
    expect(nested.shapes).toEqual(bound.overlay)
    nearby.blocks.splice(nearby.blocks.indexOf(nearby.findLineItem(anchor.itemId)!), 1)
    nearby.findLineItem(pen.itemId)!.leftId = crdtId(erase.itemId.part1, pen.itemId.part2)
    const unrelated = project(nearby, tablet, pen.itemId.part2)
    expect(unrelated.pending).toEqual([])
    expect(unrelated.shapes).toEqual(unrelated.overlay)
    pen.line!.tool = Pen.ERASER
    expect(resolve(base, local, head)).toBeUndefined()
    pen.line!.tool = Pen.FINELINER_2
    local.findLineItem(erase.itemId)!.deletedLength--
    expect(resolve(base, head, local)).toBeUndefined()
})

test('simultaneous ink and text cannot claim the same author clock', () => {
    const { base, local, head } = branches()
    createRootText(local)
    const typed = insertText(local, null, 'New typing', { authorUuid: owner })
    const stroke = head.appendLine(line(20), { authorUuid: owner })
    expect(typed).toEqual(stroke.itemId)
    expect(resolve(base, local, head)).toBeUndefined()
    expect(replay(base, [local, head]).pending).toContain(inkKey)
})

for (const nested of [false, true]) {
    test(`erasing a layer cannot hide concurrent ${nested ? 'nested' : 'direct'} ink`, () => {
        const initial = RmDocument.empty(owner)
        const layer = initial.defaultLayerId()!
        let parent = layer
        if (nested) {
            parent = initial.createLayer('Nested', { authorUuid: owner })
            const group = initial.blocks.find(block => block.type === 'sceneGroupItem'
                && block.nodeId?.part2 === parent.part2)
            if (group?.type !== 'sceneGroupItem') throw new Error('missing nested group')
            group.parentId = layer
            group.leftId = crdtId(0, 0)
        }
        const old = initial.appendLine(line(10), { authorUuid: owner, parentId: parent })
        const base = initial.serialize()
        const local = RmDocument.parse(base)
        local.tombstone(old.itemId)
        const head = RmDocument.parse(base)
        const erased = local.blocks.find(block => block.type === 'sceneGroupItem'
            && block.nodeId?.part2 === layer.part2)
        if (erased?.type !== 'sceneGroupItem') throw new Error('missing erased layer')
        erased.deletedLength = 1
        erased.nodeId = null
        head.appendLine(line(20), { authorUuid: relay, parentId: parent })
        if (nested) head.setLayerVisible(layer, false, { authorUuid: relay })
        for (const observed of [true, false]) {
            for (const [draft, live] of [[local, head], [head, local]] as const) {
                const result = resolve(base, draft, live, observed)!
                const doc = RmDocument.parse(result)
                expect(doc.layers().map(l => [l.nodeId, l.visible])).toEqual([[layer, !nested]])
                expect([...doc.tree().walk()].flatMap(([, item]) => item.kind === 'line' ? [item.points[0]!.x] : [])).toEqual([20])
                expect(merge_scene(base, draft.serialize(), result, observed, [])).toEqual(result)
                const later = RmDocument.parse(result)
                const membership = later.blocks.find(b => b.type === 'sceneGroupItem' && b.nodeId?.part2 === layer.part2)
                if (membership?.type !== 'sceneGroupItem') throw Error('Missing membership')
                membership.deletedLength = 1
                membership.nodeId = null
                const deletion = merge_scene(result, later.serialize(), result, observed, [])
                expect(RmDocument.parse(deletion!).layers()).toHaveLength(0)
            }
        }
    })
}

test('ink follows a moved group without restoring its deleted parent', () => {
    const moved = RmDocument.empty(owner)
    const outer = moved.blocks.find(b => b.type === 'sceneGroupItem')!
    const inner = moved.createLayer('Moved', { authorUuid: owner })
    const link = moved.blocks.filter(b => b.type === 'sceneGroupItem').at(-1)!
    link.parentId = outer.nodeId!
    link.leftId = crdtId(0, 0)
    const base = moved.serialize()
    const peer = RmDocument.parse(base)
    peer.appendLine(line(30), { authorUuid: tablet, parentId: inner })
    moved.setLayerVisible(outer.nodeId!, false, { authorUuid: owner })
    const id = crdtId(link.itemId.part1, 999)
    moved.blocks.push({ ...link, itemId: id, parentId: outer.parentId, leftId: outer.itemId })
    for (const item of [outer, link]) {
        item.deletedLength = 1
        item.nodeId = null
    }
    const hidden = RmDocument.parse(moved.serialize())
    hidden.createLayer('Detached', { authorUuid: owner })
    const unreachable = hidden.blocks.filter(b => b.type === 'sceneGroupItem').at(-1)!
    unreachable.parentId = link.parentId
    unreachable.leftId = link.itemId
    for (const observed of [false, true]) for (const [draft, head] of [[moved, peer], [peer, moved]] as const) {
        expect(resolve(base, draft === moved ? hidden : peer, head === moved ? hidden : peer, observed)).toBeUndefined()
        const result = resolve(base, draft, head, observed)!
        const doc = RmDocument.parse(result)
        expect(doc.layers().map(l => l.nodeId)).toEqual([inner])
        expect([...doc.tree().walk()].map(([, item]) => item.kind)).toEqual(['group', 'line'])
        expect(merge_scene(base, draft.serialize(), result, observed, [])).toEqual(result)
        const later = doc.blocks.filter(b => b.type === 'sceneGroupItem').at(-1)!
        later.deletedLength = 1
        later.nodeId = null
        expect(RmDocument.parse(merge_scene(result, doc.serialize(), result, observed, [])!).layers()).toHaveLength(0)
    }
    for (const detached of [link.parentId, crdtId(1, 998)]) {
        const selected = RmDocument.parse(moved.serialize())
        selected.blocks.find(b => b.type === 'sceneInfo')!.currentLayer = lww(crdtId(1, 1000), detached)
        for (const observed of [false, true]) {
            expect(resolve(base, selected, peer, observed)).toBeUndefined()
            expect(resolve(base, peer, selected, observed)).toBeUndefined()
        }
        // The three-way import defers this case. 3.29 saves the register
        // unchanged without reviving the retired group.
        const saved = replay(base, [selected, peer]).page!
        const selectedLayer = saved.blocks.find(b => b.type === 'sceneInfo')!.currentLayer
        const slot = selectedLayer.timestamp.part1
        expect(saved.authorTable().get(slot)).toBe(owner)
        expect(selectedLayer.timestamp.part2).toBe(1000)
        expect(selectedLayer.value).toEqual(crdtId(detached.part1 ? slot : 0, detached.part2))
        expect(saved.layers().map(l => l.label)).toEqual(['Moved'])
    }
})

for (const hasRootText of [false, true]) {
    test(`cyclic text cannot be imported into a page ${hasRootText ? 'with' : 'without'} existing text`, () => {
        const initial = RmDocument.empty(owner)
        if (hasRootText) createRootText(initial)
        const { base, local, head } = branches(initial)
        if (!hasRootText) createRootText(local)
        const id = insertText(local, null, 'Cyclic', { authorUuid: tablet })
        local.rootTextBlock!.textItems[0]!.leftId = id
        head.appendLine(line(20), { authorUuid: relay })
        expect(resolve(base, local, head)).toBeUndefined()
        expect(replay(base, [local, head]).pending).toContain(inkKey)
    })
}

const localImage = 'de000000-0000-4000-a000-000000000001'
const headImage = 'de000000-0000-4000-a000-000000000002'

function addImage(doc: RmDocument, author: string, uuid: string, register = true, ext = 'png') {
    const slot = doc.resolveAuthor(author)
    const timestamp = crdtId(slot, doc.maxClock() + 1)
    if (register) doc.blocks.push({
        type: 'sceneImageInfo', version: { min: 3, current: 3 }, extraData: new Uint8Array(),
        images: [{ uuid, filename: lww(timestamp, `${uuid}.${ext}`), flags: lww(timestamp, Uint8Array.of(17, 0)) }],
    })
    return doc.appendImage({
        kind: 'image', uuid: lww(timestamp, uuidToBytesLE(uuid)), timestamp, filename: null,
        vertices: [0, 300, 0, 0, 200, 300, 1, 0, 200, 600, 1, 1, 0, 600, 0, 1],
        indices: [0, 1, 2, 2, 3, 0],
    }, { authorUuid: author })
}

test('concurrent drags keep ink and photos on either side of a nested group', () => {
    for (const sorted of [false, true]) for (const photo of [false, true]) {
        const doc = RmDocument.empty(owner)
        const bottom = photo ? addImage(doc, owner, localImage) : doc.appendLine(line(0), { authorUuid: owner })
        const group = addInkGroup(doc, owner)
        doc.appendLine({ ...line(0), color: PenColor.BLUE }, { authorUuid: owner, parentId: group.nodeId })
        const top = doc.appendLine({ ...line(0), color: PenColor.RED }, { authorUuid: owner })
        doc.appendLine({ ...line(0), color: PenColor.GREEN }, { authorUuid: owner })
        if (sorted) doc.normalizeLayout()
        const { base, local, head } = branches(doc)
        const lower = new RefResolver(doc).toRef(bottom.itemId)!
        const upper = new RefResolver(doc).toRef(top.itemId)!
        applyOps(local, { shapes: [] }, [bottom.type === 'sceneImageItem'
            ? { type: 'move-image', item: lower, vertices: bottom.image!.vertices.map((v, i) => i % 4 ? v : v + 1) }
            : { type: 'transform-ink', items: [{ ref: lower, points: line(1).points, translation: { x: 1, y: 0 } }] }],
            { authorUuid: tablet })
        applyOps(head, { shapes: [] }, [{ type: 'transform-ink',
            items: [{ ref: upper, points: line(2).points, translation: { x: 2, y: 0 } }] }], { authorUuid: relay })
        const result = replay(base, [local, head], undefined, true)
        expect(result.pending).toEqual([])
        for (const page of [result.page!, RmDocument.parse(result.checkpoint!)]) {
            const marks = [...page.tree().walk()].flatMap(([, item]) =>
                item.kind === 'line' ? [[item.color, item.points[0]!.x]]
                : item.kind === 'image' ? [[item.filename, item.vertices[0]]] : [])
            expect(marks).toEqual([
                [photo ? localImage + '.png' : PenColor.BLACK, 1], [PenColor.BLUE, 0], [PenColor.RED, 2], [PenColor.GREEN, 0],
            ])
        }
    }
})

test('three-way import accepts an unchanged group to the left of a moved pen', () => {
    const doc = RmDocument.empty(owner)
    const group = addInkGroup(doc, owner)
    doc.appendLine(line(0), { authorUuid: owner, parentId: group.nodeId })
    const prior = doc.appendLine(line(1), { authorUuid: owner })
    const { base, local, head } = branches(doc)
    const next = local.insertLineAt({ ...line(2), moveId: prior.itemId }, { authorUuid: tablet, beforeIndex: 1 })
    expect(next.leftId).toEqual(prior.leftId)
    expect(next.rightId).toEqual(prior.itemId)
    local.tombstone(prior.itemId)
    head.appendLine(line(3), { authorUuid: relay })

    for (const observed of [false, true]) for (const [a, b] of [[local, head], [head, local]] as const) {
        const bytes = resolve(base, a, b, observed)
        expect(bytes).toBeDefined()
        const page = RmDocument.parse(bytes!)
        const authors = page.authorTable()
        const marks = [...page.tree().walk()].flatMap(([id, mark]) => mark.kind === 'line'
            ? [[authors.get(id.part1), mark.points[0]!.x, mark.moveId?.part2]] : [])
        expect(marks).toEqual([[owner, 0, undefined], [tablet, 2, prior.itemId.part2], [relay, 3, undefined]])
    }
    const link = (d: RmDocument) => d.blocks.filter(b => b.type === 'sceneGroupItem').at(-1)!
    link(head).rightId = prior.itemId
    expect(resolve(base, local, head)).toBeUndefined()
    // Equal membership records alone cannot establish a missing group.
    for (const page of [doc, local, head]) {
        link(page).rightId = crdtId(0, 0)
        link(page).nodeId = crdtId(1, 999)
    }
    expect(resolve(doc.serialize(), local, head)).toBeUndefined()
})

test('moving the last pen above a group leaves the append gap for another writer', () => {
    const a = '00000000-0000-4000-8000-000000000001'
    const b = 'ffffffff-0000-4000-8000-000000000001'
    for (const [writer, peer] of [[a, b], [b, a]] as const) {
        const doc = RmDocument.empty(owner)
        const group = addInkGroup(doc, owner)
        doc.appendLine(line(0), { authorUuid: owner, parentId: group.nodeId })
        const prior = doc.appendLine(line(1), { authorUuid: owner })
        const { base, local, head } = branches(doc)
        head.appendLine(line(4), { authorUuid: peer })
        let ref = new RefResolver(local).toRef(prior.itemId)!
        for (const x of [2, 3]) {
            applyOps(local, { shapes: [] }, [{ type: 'transform-ink', items: [{ ref, points: line(x).points }] }],
                { authorUuid: writer })
            local.normalizeLayout()
            const result = replay(base, [local, head], undefined, true)
            expect(result.pending).toEqual([])
            for (const page of [result.page!, RmDocument.parse(result.checkpoint!)]) {
                const xs = [...page.tree().walk()].flatMap(([, mark]) => mark.kind === 'line' ? [mark.points[0]!.x] : [])
                expect(xs).toEqual([0, x, 4])
            }
            const moved = live(local).find(item => item.line!.points[0]!.x === x)!
            ref = new RefResolver(local).toRef(moved.itemId)!
        }
    }
})

test('an unrelated group sharing a gap cannot reorder a directly linked run', () => {
    for (const side of ['before', 'after'] as const) {
        const doc = RmDocument.empty(owner)
        const lower = doc.appendLine(line(1), { authorUuid: owner })
        const group = addInkGroup(doc, owner)
        doc.appendLine(line(2), { authorUuid: owner, parentId: group.nodeId })
        const upper = doc.appendLine(line(3), { authorUuid: side === 'before' ? owner : tablet })
        const limit = side === 'before' ? upper : doc.appendLine(line(4), { authorUuid: owner })
        const other = addInkGroup(doc, owner)
        doc.appendLine(line(5), { authorUuid: owner, parentId: other.nodeId })
        doc.appendLine(line(6), { authorUuid: relay }).leftId = limit.itemId
        const ref = new RefResolver(doc).toRef((side === 'before' ? lower : upper).itemId)!
        doc.normalizeLayout()
        const page = RmDocument.parse(doc.serialize())
        const order = (d: RmDocument) => [...d.tree().walk()].flatMap(([, item]) =>
            item.kind === 'line' ? [item.points[0]!.x] : [])
        const expected = order(page).map(x => x === (side === 'before' ? 1 : 3) ? 9 : x)
        applyOps(page, { shapes: [] }, [{ type: 'transform-ink', items: [{ ref, points: line(9).points }] }],
            { authorUuid: tablet })
        expect(order(RmDocument.parse(page.serialize()))).toEqual(expected)
    }
})

test('unassigned timestamps stay on the original strokes and photos', () => {
    const initial = RmDocument.empty(owner)
    const pen = initial.appendLine(line(10), { authorUuid: owner })
    const photo = addImage(initial, owner, localImage)
    const missing = crdtId(2, 99)
    pen.line!.timestamp = missing
    photo.image!.timestamp = missing
    photo.image!.uuid = lww(missing, photo.image!.uuid.value)
    photo.extraValueData = Uint8Array.of(0x5f, 1, 7)
    const { base, local, head } = branches(initial)
    local.appendLine(line(20), { authorUuid: tablet })
    head.appendLine(line(30), { authorUuid: relay })
    const assets = [`${localImage}.png`]
    expect(resolve(base, local, head)).toBeUndefined()
    const result = resolve(base, local, head, true, assets)!
    const merged = RmDocument.parse(result)
    expect(live(merged)).toHaveLength(3)
    expect(replay(base, [local, head]).page!.serialize()).toEqual(result)
    expect(live(merged)[0]).toEqual(pen)
    expect(merged.blocks.find(b => b.type === 'sceneImageItem')).toEqual(photo)
    expect(merged.blocks.some(b => b.type === 'authorIds' && b.authors.has(2))).toBe(false)
    live(local)[0]!.line!.timestamp = crdtId(2, 100)
    expect(resolve(base, local, head, true, assets)).toBeUndefined()
    expect(replay(base, [local, head]).pending).toContain(inkKey)
})

test('independently verified new native image retains both branches and is repeatable', () => {
    const { base, local, head } = branches()
    addImage(local, tablet, localImage)
    addImage(head, relay, headImage)
    expect(resolve(base, local, head)).toBeUndefined()
    expect(resolve(base, local, head, true, [`${localImage}.png`])).toBeUndefined()
    expect(resolve(base, local, head, true, [`${headImage}.png`])).toBeUndefined()
    const assets = [`${localImage}.png`, `${headImage}.png`]
    const result = resolve(base, local, head, true, assets)!
    const merged = RmDocument.parse(result)
    expect([...merged.tree().walk()].flatMap(([, item]) => item.kind === 'image' ? [item.filename] : []).sort())
        .toEqual([`${localImage}.png`, `${headImage}.png`].sort())
    expect(merge_scene(base, local.serialize(), result, true, assets)).toEqual(result)
    expect(replay(base, [local, head]).page!.serialize()).toEqual(result)
})

for (const removed of [false, true]) {
    test(`verified native image registration update ${removed ? 'defers when the head omitted the placement' : 'preserves concurrent ink'}`, () => {
        const initial = RmDocument.empty(owner)
        addImage(initial, owner, localImage)
        const { base, local, head } = branches(initial)
        const registry = local.blocks.find(block => block.type === 'sceneImageInfo')
        if (!registry) throw new Error('missing image registry')
        registry.images[0]!.filename = lww(crdtId(1, 900), `${localImage}.jpg`)
        if (removed) {
            head.blocks.splice(head.blocks.findIndex(block => block.type === 'sceneImageItem'), 1)
            head.blocks.splice(head.blocks.findIndex(block => block.type === 'sceneImageInfo'), 1)
        } else {
            head.appendLine(line(20), { authorUuid: relay })
        }
        expect(resolve(base, local, head, true, [`${localImage}.png`])).toBeUndefined()
        const result = resolve(base, local, head, true, [`${localImage}.jpg`])
        if (removed) {
            expect(result).toBeUndefined()
        } else {
            const merged = RmDocument.parse(result!)
            expect([...merged.tree().walk()].flatMap(([, item]) => item.kind === 'image' ? [item.filename] : []))
                .toEqual([`${localImage}.jpg`])
            expect(live(merged).map(block => block.line!.points[0]!.x)).toEqual([20])
        }
    })
}

test('an image placement cannot acquire its registration from another branch', () => {
    const { base, local, head } = branches()
    addImage(local, tablet, localImage, false)
    addImage(head, relay, localImage)
    expect(resolve(base, local, head, true, [`${localImage}.png`])).toBeUndefined()
    expect(replay(base, [local, head]).pending).toContain(inkKey)
})

test('an image registration alone cannot be grafted onto a head placement', () => {
    const { base, local, head } = branches()
    addImage(local, tablet, localImage)
    local.blocks.pop()
    addImage(head, relay, localImage, false)
    expect(resolve(base, local, head, true, [`${localImage}.png`])).toBeUndefined()
    expect(replay(base, [local, head]).pending).toContain(inkKey)
})

test('native glyph changes defer without PDF source identity', () => {
    const { base, local, head } = branches()
    const slot = local.resolveAuthor(tablet)
    local.blocks.push({
        type: 'sceneGlyphItem', version: { min: 1, current: 1 },
        parentId: local.defaultLayerId()!, itemId: crdtId(slot, 100), leftId: crdtId(0, 0), rightId: crdtId(0, 0),
        deletedLength: 0, extraData: new Uint8Array(), extraValueData: new Uint8Array(),
        glyph: {
            kind: 'glyphRange', start: 5, length: 3, text: 'pdf',
            color: PenColor.YELLOW, rectangles: [{ x: 1, y: 2, w: 15, h: 10 }],
        },
    })
    head.appendLine(line(10), { authorUuid: relay })
    expect(resolve(base, local, head)).toBeUndefined()
})

test('an update to a layer whose membership disappeared at head is deferred', () => {
    const initial = RmDocument.empty(owner)
    const layer = initial.defaultLayerId()!
    const { base, local, head } = branches(initial)
    local.setLayerVisible(layer, false, { authorUuid: tablet })
    head.blocks.splice(head.blocks.findIndex(block => block.type === 'sceneGroupItem'), 1)
    expect(resolve(base, local, head)).toBeUndefined()
})

test('a paragraph style update cannot silently target text erased at head', () => {
    const initial = RmDocument.empty(owner)
    createRootText(initial)
    const anchor = insertText(initial, null, '\nSecond paragraph', { authorUuid: owner })
    const { base, local, head } = branches(initial)
    setParagraphStyle(local, anchor, ParagraphStyle.HEADING, { authorUuid: tablet })
    deleteText(head, [anchor])
    expect(resolve(base, local, head)).toBeUndefined()
})

test('a new item colliding with a head-only tombstone defers instead of silently dropping the addition', () => {
    const { base, local, head } = branches()
    local.appendLine(line(10), { authorUuid: tablet })
    const erased = head.appendLine(line(20), { authorUuid: tablet })
    head.tombstone(erased.itemId)
    expect(resolve(base, local, head)).toBeUndefined()
})

test('simultaneous edits keep both copies of a repeated column in one text sequence', () => {
    const initial = RmDocument.empty(owner)
    createRootText(initial)
    const shared = insertText(initial, null, 'A', { authorUuid: owner })
    initial.rootTextBlock!.blockId = crdtId(1, 37)
    const next = RmDocument.empty(owner)
    createRootText(next, { width: 200 })
    next.reserveThrough(initial.maxClock())
    insertText(next, null, 'Z', { authorUuid: owner })
    initial.blocks.push(next.rootTextBlock!)
    const { base, local, head } = branches(initial)
    insertText(local, shared, ' browser', { authorUuid: tablet })
    insertText(head, shared, ' tablet', { authorUuid: owner })
    const result = replay(base, [local, head]).page!
    const display = (doc: RmDocument) => linearizeRootText(doc.rootTextBlock!.text)
        .flatMap(p => p.spans.map(s => s.text)).join('')
    expect(display(result)).toBe('A browser tabletZ')
    const id = result.rootTextBlock!.blockId
    expect([result.authorTable().get(id.part1), id.part2]).toEqual([owner, 37])
    expect(display(merge(base, local, result))).toBe(display(result))
})

test('the journal splits protected native text only for an observed edit', () => {
    const base = nativePage('\uFEFFNotebook')
    const original = RmDocument.parse(base)
    const local = RmDocument.parse(base)
    deleteText(local, [crdtId(1, 20)])
    const erased = replay(base, [local, original]).page!
    expect(erased.rootTextBlock!.textItems.some(i => i.valueWire)).toBe(false)
    const display = (doc: RmDocument) => linearizeRootText(doc.rootTextBlock!.text)
        .flatMap(p => p.spans.map(s => s.text)).join('')
    expect(display(erased)).toBe('otebook')

    const left = RmDocument.parse(base), right = RmDocument.parse(base)
    insertText(left, crdtId(1, 27), '[WEB]', { authorUuid: tablet })
    insertText(right, crdtId(1, 27), '[PEER]', { authorUuid: relay })
    const saved = replay(base, [left, right]).page!
    expect(display(saved)).toBe('Notebook[WEB][PEER]')
    expect(saved.rootTextBlock!.textItems[0]!.valueWire?.bytes)
        .toEqual(original.rootTextBlock!.textItems[0]!.valueWire!.bytes)
    const unrelated = RmDocument.empty(owner).serialize()
    const different = RmDocument.parse(nativePage('Notebook'))
    expect(replay(unrelated, [original, different]).pending.length).toBeGreaterThan(0)
    expect(original.serialize()).toEqual(base)
})

test('paragraph styles compare wire UUIDs and refuse an ambiguous stamp', () => {
    const initial = RmDocument.empty(owner)
    createRootText(initial)
    insertText(initial, null, 'Title', { authorUuid: owner })
    const base = initial.serialize()
    const style = (author: string, value: ParagraphStyle, clock: number, slot?: number) => {
        const page = RmDocument.parse(base)
        page.rootTextBlock!.text.styles.set('0:0', { timestamp: crdtId(slot ?? page.resolveAuthor(author), clock), value })
        return page
    }
    const wire = '00000100-0000-4000-a000-000000000001'
    const other = '00000001-0000-4000-a000-000000000001'
    const winner = style(wire, ParagraphStyle.HEADING, 100)
    const saved = replay(base, [winner, style(other, ParagraphStyle.BOLD, 100)]).page!
    const stamp = saved.rootTextBlock!.text.styles.get('0:0')!
    expect(stamp.value).toBe(ParagraphStyle.HEADING)
    expect(saved.authorTable().get(stamp.timestamp.part1)).toBe(wire)
    expect(replay(base, [winner, style(other, ParagraphStyle.BOLD, 101)]).page!
        .rootTextBlock!.text.styles.get('0:0')!.value).toBe(ParagraphStyle.BOLD)
    for (const collision of [style(wire, ParagraphStyle.BOLD, 100), style(other, ParagraphStyle.BOLD, 100, 40)]) {
        expect(replay(base, [winner, collision]).pending.length).toBeGreaterThan(0)
        expect(resolve(base, winner, collision)).toBeUndefined()
        expect(resolve(base, collision, winner)).toBeUndefined()
    }
})

test('a foreign author cannot take over the missing origin of another text run', () => {
    const { base, local, head } = branches()
    createRootText(local)
    insertText(local, null, 'Text', { authorUuid: owner })
    local.rootTextBlock!.textItems[0]!.leftId = crdtId(2, 27)
    createRootText(head)
    insertText(head, null, 'Other', { authorUuid: tablet })
    const before = local.serialize()
    expect(replay(base, [local, head]).pending.length).toBeGreaterThan(0)
    expect(local.serialize()).toEqual(before)
})

test('typed width registers agree across writers and preserve incompatible extensions', () => {
    const a = '00000001-0000-4000-a000-000000000001'
    const b = '00000100-0000-4000-a000-000000000001'
    const base = RmDocument.empty(a).serialize()
    const width = (writer: string, value: number, clock: number, extended = false, slot = 1) => {
        const doc = RmDocument.parse(widthPage(writer, value, clock, slot))
        if (!extended) {
            const block = doc.rootTextBlock!
            block.extraData = block.widthData!.extraData = block.widthData!.register!.extraData = new Uint8Array()
        }
        return doc
    }
    for (const [clock, effective, author] of [[99, 936, a], [100, 700, b], [101, 700, b]] as const) {
        const merged = replay(base, [width(a, 936, 100), width(b, 700, clock)]).page!
        const column = merged.rootTextBlock!
        expect(column.text.width).toBe(effective)
        const stamp = column.widthData!.register!.timestamp
        expect(merged.authorTable().get(stamp.part1)).toBe(author)
        expect(stamp.part2).toBe(Math.max(clock, 100))
    }
    // Unresolved stamps or differing opaque fields cannot be replaced silently.
    for (const other of [width(b, 700, 101, true), width(b, 700, 101, false, 2), width(a, 750, 100)]) {
        const first = width(a, 936, 100)
        const before = other.serialize()
        expect(replay(base, [first, other]).pending.length).toBeGreaterThan(0)
        expect(other.serialize()).toEqual(before)
    }
})
