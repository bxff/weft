import { expect, test } from 'bun:test'
import { Pen, PenColor } from '@weft/rm-format'
import { rasterizePaperProInk, type NativeStroke } from '@weft/rm-ink/paper-pro'
import { inkRasterInbox } from './ink-raster-inbox'
import type { PackedStroke, RasterRequest } from './paper-pro.worker'

type Scene = Extract<RasterRequest, { order: unknown }>
const camera = { width: 28, height: 20, scale: 1, x: 0, y: 0 }
const paint = (id: number) => ({ id, camera })
const stroke = (id: number): Scene['insert'][number] => ({
    id, stroke: {
        line: {
            kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK,
            thicknessScale: 1, startingLength: 0, timestamp: { part1: 0, part2: 0 }, moveId: null,
        },
        points: new Float64Array([2, id + 2, 0, 0, 12, 150, 18, id + 4, 0, 0, 12, 150]),
    },
})
function scene(revision: number, ids: number[], added: number[]): Scene {
    return { revision, order: ids.map(id => ({ id })), insert: added.map(stroke) }
}

test('preserves every paint barrier and its native pixels while superseding unpublished scene orders', async () => {
    const a = scene(1, [1], [1])
    const b = scene(2, [1, 2, 3], [2, 3])
    const c = scene(3, [3, 1, 4], [4]) // 2 removed; 3 retained and reordered
    const d = scene(4, [4, 3], [])
    d.order[0]!.argb = 0xff112233
    const e = scene(5, [5], [5])
    const sequence: RasterRequest[] = [a, paint(10), b, c, d, paint(11), paint(12), e, paint(13)]
    function observe() {
        let packed = new Map<number, PackedStroke>()
        let order: Scene['order'] = []
        const frames: { id: number; pixels: Uint8ClampedArray }[] = []
        const scenes: number[] = []
        const run = async (request: RasterRequest) => {
            if ('order' in request) {
                scenes.push(request.revision)
                for (const added of request.insert) packed.set(added.id, added.stroke)
                order = request.order
                packed = new Map(order.map(({ id }) => {
                    const stroke = packed.get(id)
                    if (!stroke) throw Error('missing stroke ' + id)
                    return [id, stroke]
                }))
            } else {
                const strokes = order.map<NativeStroke>(({ id, argb }) => {
                    const { line, points } = packed.get(id)!
                    const unpacked = []
                    for (let i = 0; i < points.length; i += 6) {
                        unpacked.push({ x: points[i]!, y: points[i+1]!, speed: points[i+2]!,
                            direction: points[i+3]!, width: points[i+4]!, pressure: points[i+5]! })
                    }
                    return { line: { ...line, points: unpacked }, ...(argb !== undefined && { argb }) }
                })
                frames.push({ id: request.id, pixels: rasterizePaperProInk(strokes, request.camera) })
            }
        }
        return { run, scenes, frames }
    }
    const reference = observe(), candidate = observe()
    for (const r of sequence) await reference.run(r)
    let release!: () => void, entered!: () => void
    const block = new Promise<void>(done => { release = done })
    const painting = new Promise<void>(done => { entered = done })
    const enqueue = inkRasterInbox(async r => {
        if ('id' in r && r.id === 10) { entered(); await block }
        await candidate.run(r)
    })
    await enqueue(a)
    void enqueue(paint(10))
    await painting
    const next = sequence.slice(2).map(enqueue)
    expect(candidate.scenes).toEqual([1])
    release()
    await Promise.all(next)
    expect(candidate.scenes).toEqual([1, 4, 5])
    expect(candidate.frames.map(f => f.id)).toEqual([10, 11, 12, 13])
    expect(candidate.frames).toEqual(reference.frames)
    expect(candidate.frames[0]!.pixels).not.toEqual(candidate.frames[1]!.pixels)
    expect(candidate.frames[1]!.pixels).not.toEqual(candidate.frames[3]!.pixels)
})

test('applies a scene in an idle worker without waiting for the next camera request', async () => {
    const seen: RasterRequest[] = []
    const enqueue = inkRasterInbox(async r => { seen.push(r) })
    const a = scene(1, [1], [1]), b = scene(2, [], [])
    await enqueue(a)
    expect(seen[0]).toBe(a)
    await enqueue(b)
    expect(seen[1]).toBe(b)
})

test('retains only the last scene metadata and live inserts through removals and intervening paints', async () => {
    const applied: RasterRequest[] = []
    const enqueue = inkRasterInbox(async r => { applied.push(r) })
    const a = scene(1, [1, 2, 3, 4], [1, 2, 3, 4])
    const b = scene(2, [2], [])
    b.foreground = 0x123456
    const c = scene(3, [], []), d = scene(4, [5], [5])
    const last = [a, b, paint(7), c, d, paint(8)].map(enqueue)
    await Promise.all(last)
    expect(applied).toEqual([
        { ...b, insert: [a.insert[1]!] }, paint(7), d, paint(8),
    ])
})
