import { expect, test } from 'bun:test'
import { insetContourFill } from '../src/glyph-fill'
import type { Xy } from '../src/points'

const keep = { keepDetail: () => true }
const contour = (...points: [number, number][]) => points.map(([x, y]) => ({ x, y }))
const outer = contour([0, 40], [43, 0], [86, 40], [43, 80])
const hole = contour([20, 41], [43, 60], [67, 40], [43, 16])
const notch = contour([0, 0], [60, 0], [60, 70], [33, 70], [30, 8], [29.9, 70], [0, 70])
const island = contour([59, 93], [70, 70], [84, 94])
const radii = { paths: 3, details: 0.5, tips: 0.25 } as const

function* segments(lines: Xy[][]) {
    for (const line of lines) for (let i = 1; i < line.length; i++) {
        const a = line[i - 1]!, b = line[i]!
        yield { a, b, key: [JSON.stringify(a), JSON.stringify(b)].sort().join('/') }
    }
}

// Probe the disks along each *new* join independently of the writer's
// edge clearance calculation. Include holes, slit edges and both caps.
function checkNib(a: Xy, b: Xy, radius: number, contours: Xy[][], rule: 'evenodd' | 'nonzero') {
    const n = Math.ceil(Math.hypot(a.x - b.x, a.y - b.y) / radius * 2) || 1
    for (let step = 0; step <= n; step++) for (let k = 0; k <= 16; k++) {
        const r = k === 16 ? 0 : radius * 0.99999
        const x = a.x + (b.x - a.x) * step / n + r * Math.cos(k * Math.PI / 8)
        const y = a.y + (b.y - a.y) * step / n + r * Math.sin(k * Math.PI / 8)
        let winding = 0
        for (const loop of contours) for (let i = 0; i < loop.length; i++) {
            const p = loop[i]!, q = loop[(i + 1) % loop.length]!
            if ((p.x > x) === (q.x > x)) continue
            if (p.y + (q.y - p.y) * (x - p.x) / (q.x - p.x) > y) winding += Math.sign(q.x - p.x)
        }
        if (!(rule === 'evenodd' ? winding % 2 : winding))
            throw Error(`Nib escaped at ${x},${y} with radius ${r}`)
    }
}

test('linking fill passes preserves every sample, turn and nib, including counters and tiny tips', () => {
    const joins = { paths: 0, details: 0, tips: 0 }
    for (const rule of ['evenodd', 'nonzero'] as const) {
        for (const loops of [[outer, hole, island], [notch, island], [notch, outer]]) {
            for (const angle of [0, 0.37, Math.PI / 2]) {
                const c = Math.cos(angle), s = Math.sin(angle)
                const contours = loops.map(loop => loop.map(({ x, y }) => ({
                    x: c * x - s * y - 11.294, y: s * x + c * y + 2.357,
                })))
                const old = insetContourFill(contours, 3, 0.5, rule, 0.25)
                const now = insetContourFill(contours, 3, 0.5, rule, 0.25, keep)
                for (const layer of ['paths', 'details', 'tips'] as const) {
                    const before = old[layer], after = now[layer]
                    expect(after.length).toBeLessThanOrEqual(before.length)
                    expect(after.flat().map(p => JSON.stringify(p)).sort())
                        .toEqual(before.flat().map(p => JSON.stringify(p)).sort())
                    const remaining = new Map<string, number>()
                    for (const { key } of segments(before)) remaining.set(key, (remaining.get(key) ?? 0) + 1)
                    let added = 0
                    for (const { key, a, b } of segments(after)) {
                        const count = remaining.get(key) ?? 0
                        if (!count) {
                            checkNib(a, b, radii[layer], contours, rule)
                            added++
                        } else if (count === 1) remaining.delete(key)
                        else remaining.set(key, count - 1)
                    }
                    expect(remaining.size).toBe(0)
                    expect(added).toBe(before.length - after.length)
                    joins[layer] += added
                }
            }
        }
    }
    expect(joins.paths).toBeGreaterThan(0)
    expect(joins.details).toBeGreaterThan(100)
    expect(joins.tips).toBeGreaterThan(10)
})

test('filtered slivers cannot turn into connectors or cross an unpainted gap', () => {
    const separate = insetContourFill([outer, hole], 3, 0.5, 'evenodd', 0.25)
    const none = insetContourFill([outer, hole], 3, 0.5, 'evenodd', 0.25, { keepDetail: () => false })
    expect(separate.details.length).toBeGreaterThan(10)
    expect(none.details).toEqual([])
    expect(none.tips).toEqual([])
    expect(none.paths.flat()).toHaveLength(separate.paths.flat().length)
    // Reversing the inner winding fills the counter under nonzero, never under evenodd.
    const same = [outer, [...hole].reverse()]
    const even = insetContourFill(same, 3, 0.5, 'evenodd', 0.25, keep)
    const solid = insetContourFill(same, 3, 0.5, 'nonzero', 0.25, keep)
    const crosses = (paths: Xy[][]) => [...segments(paths)].some(({ a, b }) =>
        Math.abs(a.y - 40) < 3 && Math.abs(b.y - 40) < 3 && Math.min(a.x, b.x) < 34 && Math.max(a.x, b.x) > 52)
    expect(crosses(even.paths)).toBe(false)
    expect(crosses(solid.paths)).toBe(true)
})

test('a large detail sweep stays separate without relaxing native fill limits', () => {
    const tall = [0, 9000, 18000, 27000].map(dx => outer.map(({ x, y }) => ({ x: dx + x * 100, y: y * 100 })))
    const old = insetContourFill(tall, 3, 0.5, 'evenodd')
    expect(old.details.length).toBeGreaterThan(8192)
    expect(insetContourFill(tall, 3, 0.5, 'evenodd', undefined, keep).details).toEqual(old.details)
    expect(() => insetContourFill(tall, 0.5, 0.25, 'evenodd', undefined, keep)).toThrow(/too complex/)
})
