import { flowSeeds } from '../../scripts/flow-seeds'
import { exportedColumns, letters } from '../../scripts/compare-format-exports'
import { typedPageFlow } from '../../packages/rm-format/test/typed-page-flow'
import { nativePage, widthPage } from '../../packages/rm-format/test/column-fixtures'
import { beforeAll, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import init, { Blobs, ClientLog, desktop_merge, EditSet, guest_ink, merge_scene, new_catalogue, Vault } from '../target/revisions/weft_revisions.js'
import {
    createRootText, crdtId, deleteText, insertFormatCode, insertText, planFormatEdits, linearizeRootText, lww, Pen, PenColor, RmDocument, rootTextCharPositions,
    setParagraphStyle, ParagraphStyle, uuidToBytesLE, type CrdtId, type Line, type SceneLineItemBlock,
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

test('pen edits and checkpoint resume preserve the tablet’s formatting for missing, erased and future origins', () => {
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
        // A recorded Paper Pro export styles A for absent *earlier* clocks.
        // A future marker remains inactive through unrelated ink changes.
        const active = !endpoint.startsWith('future')
        const expected = { bold: active && code === 1, italic: active && code === 3 }
        const check = (doc: RmDocument) => {
            const text = doc.rootTextBlock!.text
            expect(linearizeRootText(text)[0]!.spans).toEqual([{ text: 'A', ...expected }])
            expect(planFormatEdits(text, [expected])).toEqual({ deleteIds: [], inserts: [] })
        }
        check(local)
        local.appendLine(line(20), { authorUuid: tablet })
        head.appendLine(line(40), { authorUuid: relay })
        check(replay(base, [local]).page!)
        const { page, checkpoint } = replay(base, [local, head], undefined, true)
        check(page!)
        check(RmDocument.parse(guest_ink(page!.serialize())!))
        check(RmDocument.parse(checkpoint!, { readOnly: true }))
    }
})

test('later literals cannot activate ignored styles after two independent pen saves', () => {
    for (const side of ['open-left', 'open-right', 'close-left', 'close-right']) for (const second of [false, true]) {
        const d = RmDocument.empty(owner)
        createRootText(d)
        const id = (clock: number) => crdtId(clock ? 1 : 0, clock)
        const row = (clock: number, left: number, right: number, value: string | number) => ({
            itemId: id(clock), leftId: id(left), rightId: id(right), value, deletedLength: 0,
        })
        d.rootTextBlock!.textItems.push(
            row(1000, 0, 0, 'A'),
            row(1010, side === 'open-left' ? 1100 : 0, side === 'open-right' ? 1100 : 1000, 1),
            row(1011, side === 'close-left' ? 1100 : 1000, side === 'close-right' ? 1100 : 0, 2),
            row(1100, 1000, 0, 'X'),
        )
        if (second) d.rootTextBlock!.textItems.push(
            row(1200, 1100, 0, 'Y'), row(1210, 1100, 1200, 3), row(1211, 1200, 1400, 4),
        )
        const { base, local, head } = branches(d)
        const check = (doc: RmDocument) => {
            expect(linearizeRootText(doc.rootTextBlock!.text)[0]!.spans, side)
                .toEqual([{ text: second ? 'AXY' : 'AX', bold: false, italic: false }])
            expect(live(doc)).toHaveLength(2)
        }
        local.appendLine(line(20), { authorUuid: tablet })
        head.appendLine(line(40), { authorUuid: relay })
        const { pending, page, checkpoint } = replay(base, [local, head], undefined, true)
        expect(pending, side).toEqual([])
        check(page!)
        check(RmDocument.parse(checkpoint!))
        check(merge(base, local, head))
    }
})

test('a system letter and other pending commands keep their origins after a pen save', () => {
    const original = readFileSync(new URL('../../fixtures/format-origin-chronological.rm', import.meta.url))
    for (const extra of ['system', 'unpaired', 'two future links']) {
        const d = RmDocument.parse(original)
        const items = d.rootTextBlock!.textItems
        if (extra === 'system') {
            items.unshift({ itemId: crdtId(0, 900), leftId: crdtId(0, 0), rightId: crdtId(0, 0), deletedLength: 0, value: 'W' })
        } else {
            items.push({ itemId: crdtId(1, 1200), leftId: crdtId(1, extra === 'unpaired' ? 1000 : 1300),
                rightId: crdtId(1, 1400), value: 4, deletedLength: 0 })
        }
        const { base, local, head } = branches(d)
        local.appendLine(line(20), { authorUuid: tablet })
        head.appendLine(line(40), { authorUuid: relay })
        const { pending, checkpoint } = replay(base, [local, head], undefined, true)
        expect(pending).toEqual([])
        const page = RmDocument.parse(checkpoint!)
        const origins = (doc: RmDocument) => {
            const authors = doc.authorTable()
            const id = ({ part1, part2 }: ReturnType<typeof crdtId>) => [part1 === 0 ? 'system' : authors.get(part1), part2]
            return doc.rootTextBlock!.textItems.map(t => [id(t.itemId), id(t.leftId), id(t.rightId), t.value, t.deletedLength])
        }
        expect(origins(page)).toEqual(origins(d))
        expect(linearizeRootText(page.rootTextBlock!.text)[0]!.spans)
            .toEqual([{ text: extra === 'system' ? 'WA' : 'A', bold: false, italic: false }])
    }
})

test('a stroke erase or competing moves retain chronological text and the surviving ink', () => {
    const original = readFileSync(new URL('../../fixtures/format-origin-chronological.rm', import.meta.url))
    for (const mode of ['erase', 'move', 'both move']) {
        const d = RmDocument.parse(original)
        const pen = d.appendLine(line(10), { authorUuid: owner })
        const { base, local, head } = branches(d)
        local.tombstone(pen.itemId)
        if (mode !== 'erase') local.appendLine({ ...line(20), moveId: pen.itemId }, { authorUuid: tablet })
        const move = mode === 'both move'
        if (move) head.tombstone(pen.itemId)
        head.appendLine({ ...line(30), moveId: move ? pen.itemId : null }, { authorUuid: relay })
        const { pending, page, checkpoint } = replay(base, [local, head], undefined, true)
        expect(pending).toEqual([])
        const visible = (doc: RmDocument) => [...doc.tree().walk()]
            .flatMap(([, item]) => item.kind === 'line' ? [item.points[0]!.x] : [])
        const joined = merge(base, local, head)
        expect(visible(joined)).toHaveLength(mode === 'move' ? 2 : 1)
        for (const doc of [page!, RmDocument.parse(checkpoint!), joined]) {
            expect(linearizeRootText(doc.rootTextBlock!.text)[0]!.spans, mode)
                .toEqual([{ text: 'A', bold: false, italic: false }])
            expect(visible(doc), mode).toEqual(visible(joined))
        }
    }
})

test('introducing formatting to existing text keeps the observed position of the original letter', () => {
    for (const code of [1, 3]) for (const left of [false, true]) for (const stored of [false, true]) {
        const d = RmDocument.empty(owner)
        createRootText(d)
        const id = (clock: number) => crdtId(clock ? 1 : 0, clock)
        const row = (clock: number, a: number, b: number, value: string | number) => ({
            itemId: id(clock), leftId: id(a), rightId: id(b), value, deletedLength: 0,
        })
        d.rootTextBlock!.textItems.push(row(1000, 0, 0, 'A'))
        const { base, local, head } = branches(d)
        const items = local.rootTextBlock!.textItems
        items.splice(stored ? 0 : 1, 0, row(1010, left ? 1100 : 0, 1000, code))
        items.push(row(1011, 1000, left ? 0 : 1100, code + 1))
        head.appendLine(line(20), { authorUuid: tablet })
        for (const saves of [[local], [local, head]]) {
            const { pending, checkpoint } = replay(base, saves, undefined, true)
            expect(pending).toEqual([])
            const page = RmDocument.parse(checkpoint!)
            expect(linearizeRootText(page.rootTextBlock!.text)[0]!.spans).toEqual([
                { text: 'A', bold: stored && code === 1, italic: stored && code === 3 },
            ])
            expect(live(page)).toHaveLength(saves.length - 1)
        }
    }
})

test('inking either side of an archived format boundary preserves the exported text', () => {
    for (const [name, encoded, expected] of exportedColumns('format-boundaries', 272)) {
        const base = Buffer.from(encoded, 'base64')
        const local = RmDocument.parse(base), head = RmDocument.parse(base)
        const check = (doc: RmDocument) => expect(letters(doc), name).toEqual(expected)
        check(local)
        local.appendLine(line(20), { authorUuid: tablet })
        head.appendLine(line(40), { authorUuid: relay })
        const { page, checkpoint, pending } = replay(base, [local, head], undefined, true)
        expect(pending, name).toEqual([])
        for (const doc of [page!, RmDocument.parse(checkpoint!, { readOnly: true })]) {
            check(doc)
            expect(live(doc), name).toHaveLength(2)
        }
    }
})

// Compare the raw positions as well as the visible runs. A dropped literal
// can disappear from both views of the text without affecting a page hash
// comparison between the two receiving clients.
function columnRows(doc: RmDocument) {
    const authors = doc.authorTable()
    const id = ({ part1, part2 }: CrdtId) => [part1 ? authors.get(part1) ?? part1 : 0, part2]
    return doc.rootTextBlock!.textItems.map(row => JSON.stringify([
        id(row.itemId), id(row.leftId), id(row.rightId), row.value, row.deletedLength,
    ])).sort()
}

// Keep compare-format-exports strict. Here we also need to detect a reader
// that loses the same letter on every peer, even before the first pen edit.
function neighbouringDisplays(name: string, doc: RmDocument, exported: [string, number][]) {
    const displays: ReturnType<typeof letters>[] = [exported]
    // On fourteen synthetic pages the Paper Pro omitted literals with a
    // later right neighbour. The only other reading we allow keeps every
    // live literal, in source order. The fixtures erase A, B or C from ABC.
    // Check the parser too. The joined cases store BC as a single row.
    const cut = /^separate-[13]-(?:true|false)-(start|mid|tail)-true$/.exec(name)?.[1]
    if (cut || /^save-[13]-join$/.test(name)) {
        const required = !cut ? ['BC'] : cut === 'start' ? ['B', 'C'] : cut === 'mid' ? ['A', 'C'] : ['A', 'B']
        const live = doc.rootTextBlock!.textItems.flatMap(row =>
            !row.deletedLength && typeof row.value === 'string' ? [row.value] : [])
        expect(live, name).toEqual(required)
        displays.push(Array.from(required.join(''), letter => [letter, 0]))
    }
    // In four more exports one style boundary falls inside a pair. Only
    // that letter and bit can differ. No missing or extra glyphs here.
    const pair = /^separate-([13])-true-(start|tail)-false$/.exec(name)
    if (pair) {
        const boundary = pair[2] === 'start' ? 'C' : 'B'
        const bit = pair[1] === '1' ? 1 : 2
        displays.push(exported.map(([letter, style]) => [letter, letter === boundary ? style ^ bit : style]))
    }
    return displays
}

test('neighbouring text runs retain every reference and both pen edits across each handoff', () => {
    const cases = exportedColumns('format-neighbours', 40)
    // 5d552473 mergeRootTextInto(A, ABC), both runs at (1,100). The writer
    // produced B.right=C and C.left=B. Hiding forward references loses B.
    const merged = readFileSync(new URL('../../fixtures/format-weft-v1-merge.rm', import.meta.url))
    cases.push(['Weft v1 merge', merged.toString('base64'), [['A', 0], ['B', 0], ['C', 0]]])
    for (const [name, encoded, expected] of cases) {
        const base = Buffer.from(encoded, 'base64')
        const original = RmDocument.parse(base)
        const text = letters(original), rows = columnRows(original)
        expect(neighbouringDisplays(name, original, expected), name).toContainEqual(text)
        const local = RmDocument.parse(base), head = RmDocument.parse(base)
        local.appendLine(line(20), { authorUuid: tablet })
        head.appendLine(line(40), { authorUuid: relay })
        const check = (doc: RmDocument, xs: number[]) => {
            expect(columnRows(doc), name).toEqual(rows)
            expect(letters(doc), name).toEqual(text)
            expect(live(doc).map(b => b.line!.points[0]!.x).sort((a, b) => a - b), name).toEqual(xs)
        }
        check(RmDocument.parse(guest_ink(base)), [])
        check(RmDocument.parse(resolve(base, local, head)!), [20, 40])
        check(RmDocument.parse(desktop_merge(base, local.serialize(), head.serialize())!), [20, 40])
        for (const edits of [[], [local], [local, head]]) {
            const { page, checkpoint, pending } = replay(base, edits, undefined, true)
            expect(pending, name).toEqual([])
            const xs = [20, 40].slice(0, edits.length)
            check(page!, xs)
            check(RmDocument.parse(checkpoint!), xs)
        }
    }
})

test('a marker used by ink, a paragraph or another writer must keep the page pending', () => {
    const raw = readFileSync(new URL('../../fixtures/format-origin-forward.rm', import.meta.url))
    expect(replay(raw, []).pending).toEqual([])
    for (const variant of ['ink', 'paragraph', 'left', 'right', 'cycle', 'two edges', 'span', 'wrong pair']) {
        const doc = RmDocument.parse(raw)
        const root = doc.rootTextBlock!
        const [, open, close, future] = root.textItems
        const target = open!.itemId
        const stamp = crdtId(1, 500)
        if (variant === 'ink') {
            const layer = doc.blocks.find(b => b.type === 'treeNode' && b.nodeId.part2 === doc.defaultLayerId()!.part2)
            if (!layer || layer.type !== 'treeNode') throw new Error('missing ink layer')
            layer.anchorId = lww(stamp, target)
            layer.anchorType = lww(stamp, 2)
            layer.anchorThreshold = lww(stamp, 0)
            layer.anchorOriginX = lww(stamp, -464)
            doc.appendLine(line(20), { authorUuid: owner })
        } else if (variant === 'paragraph') {
            root.text.styles.set(target.part1 + ':' + target.part2, lww(stamp, ParagraphStyle.HEADING))
        } else if (variant === 'left' || variant === 'right') {
            const end = crdtId(0, 0)
            root.textItems.push({ itemId: stamp, deletedLength: 0, value: 'X',
                leftId: variant === 'left' ? target : end, rightId: variant === 'right' ? target : end })
        } else if (variant === 'cycle') future!.rightId = target
        else if (variant === 'two edges') close!.leftId = future!.itemId
        else if (variant === 'span') {
            future!.itemId = crdtId(1, 409)
            future!.value = null
            future!.deletedLength = 2
        } else close!.value = 4
        const bytes = doc.serialize()
        expect(bytes, variant).not.toEqual(raw)
        expect(replay(bytes, []).pending, variant).toContain(inkKey)
    }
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

test('an erase only removes the placement it saw across replay, direct sync and Try Weft', () => {
    const initial = RmDocument.empty(owner)
    const old = initial.appendLine(line(10), { authorUuid: owner })
    const { base, local, head } = branches(initial)
    local.tombstone(old.itemId)
    head.tombstone(old.itemId)
    const moved = head.appendLine({ ...line(30), moveId: old.itemId }, { authorUuid: relay })

    const compare = (before: Uint8Array, a: RmDocument, b: RmDocument, observedMove: boolean) => {
        // After the move has been seen, only the erasing peer has a new save.
        const result = replay(before, observedMove ? [a] : [a, b], undefined, true)
        expect(result.pending).toEqual([])
        const check = (page: RmDocument) => {
            const strokes = live(page)
            expect(strokes.map(s => s.line!.points[0]!.x)).toEqual(observedMove ? [] : [30])
            if (!observedMove) {
                const pen = strokes[0]!
                expect(page.authorTable().get(pen.itemId.part1)).toBe(relay)
                expect(pen.itemId.part2).toBe(moved.itemId.part2)
                expect(pen.line!.moveId!.part2).toBe(old.itemId.part2)
                expect(page.authorTable().get(pen.line!.moveId!.part1)).toBe(owner)
            }
        }
        check(result.page!)
        check(RmDocument.parse(result.checkpoint!))
        for (const [left, right] of [[a, b], [b, a]] as const) {
            for (const observed of [true, false])
                check(RmDocument.parse(resolve(before, left, right, observed)!))
            check(RmDocument.parse(desktop_merge(before, left.serialize(), right.serialize())!))
        }
    }
    compare(base, local, head, false)
    const afterMove = head.serialize()
    const later = RmDocument.parse(afterMove)
    later.tombstone(moved.itemId)
    compare(afterMove, later, head, true)

    // A move link cannot make a different pen into a translation.
    moved.line!.color = PenColor.RED
    for (const observed of [true, false]) expect(resolve(base, local, head, observed)).toBeUndefined()
    expect(desktop_merge(base, local.serialize(), head.serialize())).toBeUndefined()
})
