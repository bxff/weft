import { expect, test } from 'bun:test'
import { END_MARKER, Pen, PenColor, RmDocument, ROOT_ID, type SceneLineItemBlock } from '@weft/rm-format'
import { applyRemoteOps, lineBlockToAddOp } from '@weft/sync-engine'
import { createNativeInkOrigin, mergeNativeInkOrigin } from '../src/native-ink-origin'

const tablet = '726a3862-c538-4181-a315-0f58fce78ae1'
const web = '618d814a-dfcf-46ef-b0ee-d891ef537978'
const origin = 'a46a75a0-e33e-40a3-b16f-aa7d6c597c18'

function stroke(doc: RmDocument, x: number, author = tablet) {
    const block = doc.appendLine({
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, thicknessScale: 3, startingLength: 0,
        points: [{ x, y: 45, speed: 0, direction: 0, width: 5, pressure: 100 }],
        timestamp: ROOT_ID, moveId: null,
    }, { authorUuid: author })
    if (author === tablet) {
        block.version = { min: 2, current: 2 }
        block.line!.timestamp = ROOT_ID
    }
    return block
}

function ink(bytes: Uint8Array) {
    const page = RmDocument.parse(bytes)
    return page.blocks.filter((b): b is SceneLineItemBlock => b.type === 'sceneLineItem' && !!b.line)
        .map(b => [page.authorTable().get(b.itemId.part1), b.line!.points[0]!.x])
        .sort((a, b) => Number(a[1]) - Number(b[1]))
}

test('marker-linked ink preserves either arrival order and requires an unbroken live prefix', () => {
    const initial = RmDocument.empty(tablet)
    const prior = stroke(initial, 10)
    const base = initial.serialize()
    const marked = createNativeInkOrigin(base, origin)!
    expect(marked).toBeTruthy()
    const marker = { author: origin, clock: marked.clock }
    const native = RmDocument.parse(marked.bytes)
    const first = stroke(native, 30)
    const branch = native.serialize()
    const browser = RmDocument.parse(base)
    const remoteStroke = lineBlockToAddOp(browser, stroke(browser, 20, web))

    const noHistory = new Set<string>()
    const merge = (candidate: Uint8Array, head: Uint8Array, published = noHistory) =>
        mergeNativeInkOrigin(marked.bytes, candidate, head, marker, [], published)
    const nativeFirst = merge(branch, base)!
    const combined = RmDocument.parse(nativeFirst.bytes)
    applyRemoteOps(combined, { shapes: [] }, [remoteStroke])
    const relayFirst = merge(branch, browser.serialize())!
    const all = [[tablet, 10], [web, 20], [tablet, 30]]
    expect(ink(combined.serialize())).toEqual(all)
    expect(ink(relayFirst.bytes)).toEqual(all)
    const accepted = new Set(relayFirst.publishedIds)
    expect(merge(branch, relayFirst.bytes, accepted)?.changed).toBe(false)
    expect(merge(branch, browser.serialize(), accepted)).toBeNull()

    stroke(native, 40)
    const progressive = merge(native.serialize(), relayFirst.bytes, accepted)!
    expect(ink(progressive.bytes)).toEqual([...all, [tablet, 40]])

    const deleted = RmDocument.parse(relayFirst.bytes)
    const formerlyLive = deleted.blocks.find((b): b is SceneLineItemBlock =>
        b.type === 'sceneLineItem' && b.line?.points[0]?.x === 30)!
    formerlyLive.line = null
    formerlyLive.deletedLength = 1
    expect(merge(native.serialize(), deleted.serialize(), accepted)).toBeNull()

    const originLink = first.leftId
    first.leftId = prior.itemId
    expect(merge(native.serialize(), browser.serialize())).toBeNull()
    first.leftId = originLink
    native.blocks.splice(native.blocks.findIndex(b => b.type === 'sceneLineItem' && b.line?.points[0]?.x === 10), 1)
    expect(merge(native.serialize(), browser.serialize())).toBeNull()
})
