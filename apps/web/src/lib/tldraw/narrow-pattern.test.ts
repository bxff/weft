import { expect, test } from 'bun:test'
import { DEFAULT_THEME, GeoShapeGeoStyle, GeoShapeUtil, Mat } from 'tldraw'
import { RmDocument } from '@weft/rm-format'
import { projectedLine, RM_SCALE, type Xy } from '@weft/rm-ink'
import { hashStrokes } from '../../../../../packages/sync-engine/src/apply-ops'
import { createHeadlessProjector } from './headless-projection'
import { projectionRevision } from './shape-projection'
import { shapeFill } from './shape-fill'

const project = createHeadlessProjector(() => { throw Error('Unexpected label') })
const ink = 0xff000000 + parseInt(DEFAULT_THEME.colors.light.blue.pattern.slice(1), 16)
const shape = (geo: string, w: number, scale: number, h = 88.8, rotation = 0.43) => ({
    id: 'shape:probe', type: 'geo' as const, x: -20.5, y: 31.7, rotation,
    props: { ...GeoShapeUtil.prototype.getDefaultProps(), geo, w, scale, h, color: 'blue',
        dash: 'none', fill: 'pattern', size: 'xl' },
})

// Independent SDK tile coordinates in defaultStyleDefs.generateImage.
// Both endpoints must fit the same convex, round-capped dash.
function insideHatch(points: Xy[], radius: number, scale: number) {
    const tile = 8 * scale
    const u = Math.floor(points[0]!.x / tile) * tile
    const v = Math.floor(points[0]!.y / tile) * tile
    return [1, 5, 9].some(index => {
        const ax = u + index * tile / 12, ay = v + (index + 2) * tile / 12
        const size = tile / 6
        return points.every(p => {
            const t = Math.max(0, Math.min(1, (p.x - ax - (p.y - ay)) / (2 * size)))
            return Math.hypot(p.x - ax - t * size, p.y - ay + t * size) + radius <= 1.25 * scale / 2
        })
    })
}

test('a narrow pattern leaves editable strokes inside the rotated shape and SDK dashes after wire rounding', () => {
    const authorUuid = 'c8050a7c-9999-4999-a999-000000000145'
    for (const [geo, w, h, scale] of [
        ['rectangle', 1.15, 88.8, 1], ['rectangle', 88.8, 1.15, 1],
        ['triangle', 1.15, 88.8, 1], ['triangle', 1.6, 88.8, 1.5],
    ] as const) for (const rotation of [0, 0.43, -1.2]) {
        const obj = shape(geo, w, scale, h, rotation)
        const inverse = Mat.Inverse(Mat.Translate(obj.x, obj.y).rotate(rotation))
        const doc = RmDocument.empty(authorUuid)
        for (const stroke of project(obj).parts.flatMap(p => p.strokes)) {
            if (stroke.argb === ink) doc.appendLine(projectedLine(stroke), { authorUuid })
        }
        const page = RmDocument.parse(doc.serialize(), { strictFraming: true })
        const lines = [...page.tree().walk()].flatMap(([, line]) => line.kind === 'line' ? [line] : [])
        expect(lines.length).toBeGreaterThan(0)
        for (const line of lines) {
            const radius = line.points[0]!.width * RM_SCALE / 8
            const local = line.points.map(p => Mat.applyToPoint(inverse, { x: p.x * RM_SCALE, y: p.y * RM_SCALE }))
            expect(local.length).toBeGreaterThanOrEqual(2)
            expect(local.length).toBeLessThanOrEqual(26)
            expect(local.length % 2).toBe(0)
            for (let i = 1; i < local.length; i += 2) expect(local[i]).not.toEqual(local[i - 1])
            expect(insideHatch(local, radius, scale)).toBe(true)
            for (const { x, y } of local) {
                const slope = w / (2 * h)
                const edge = geo === 'triangle'
                    ? (slope * y - Math.abs(x - w / 2)) / Math.hypot(1, slope)
                    : Math.min(x, w - x, y)
                expect(Math.min(h - y, edge)).toBeGreaterThanOrEqual(radius)
            }
        }
    }
})

test('narrow patterns verify earlier paper strokes and preserve ordinary pattern ownership', () => {
    // Unmodified projections from the grid and narrow-fill revisions.
    for (const [geo, key, hashes, separateKey, stripesKey, hatchHash] of [
        ['rectangle', 'bc719581', ['2:59fa4d95'], 'ee68fe93', 'ee68fe93', '2:3033fb3'],
        ['triangle', '62dc2d25', ['2:14fe8130', '2:69bf1c2f'], '44d11cbe', '558b626b', '2:d586a969'],
        ['star', 'c2eaa05', ['2:1e610d12', '2:6fe64c6a'], '79f9cffa', '50ec7777', '2:dd4a0eb9'],
    ] as const) {
        const obj = shape(geo, 1.15, 1)
        const verified = project(obj, key), current = project(obj)
        expect(verified.renderRevision).toBe(key)
        expect(verified.parts.map(p => hashStrokes(p.strokes))).toEqual([...hashes])
        expect(current.renderRevision).not.toBe(key)
        const separate = project(obj, separateKey)
        expect(separate.renderRevision).toBe(separateKey)
        expect(separate.parts.slice(0, verified.parts.length)).toEqual(verified.parts)
        const stripes = project(obj, stripesKey)
        expect(stripes.renderRevision).toBe(stripesKey)
        expect(hashStrokes(stripes.parts.at(-1)!.strokes)).toBe(hatchHash)
        expect(stripes.parts.at(-1)).toEqual(separate.parts.at(-1))
        expect(current.parts.slice(0, -1)).toEqual(stripes.parts.slice(0, -1))
        expect(current.renderRevision).not.toBe(stripesKey)
        const paper = (parts: typeof current.parts) => parts.slice(0, -1).flatMap(p =>
            p.strokes.flatMap(s => s.points.map(q => [q.x, q.y, q.width].join(',')))).sort()
        expect(paper(current.parts)).toEqual(paper(separate.parts))
        expect(current.parts.at(-1)!.strokes.every(s => s.argb === ink)).toBe(true)
        expect(project(obj, 'unknown')).toEqual(current)
    }
    const wide = project(shape('rectangle', 4, 1))
    expect(wide.renderRevision).toBe('df36be40')
    expect(wide.parts.map(p => hashStrokes(p.strokes))).toEqual(['2:3584ecb9', '2:cab7f4e8'])
    // Additional pattern scans cannot displace an already representable
    // paper stroke when the supplementary pass would exceed its budget.
    const long = project(shape('rectangle', 100000, 1, 1.15))
    expect(long.parts.map(p => hashStrokes(p.strokes))).toEqual(['2:5b2cc2aa'])
})

test('clipped hatches retain every stored stripe on the SDK geometry set and stay separate across gaps', () => {
    const colored = (page: ReturnType<typeof project>) =>
        page.parts.flatMap(p => p.strokes.filter(s => s.argb === ink))
    const rows = (lines: ReturnType<typeof colored>) => lines.flatMap(line => {
        const pts = projectedLine(line).points
        const keys: string[] = []
        for (let i = 0; i < pts.length; i += 2) {
            keys.push(pts.slice(i, i + 2).map(p => [p.x, p.y, p.width].join('/')).sort().join(','))
        }
        return keys
    }).sort()
    for (const geo of GeoShapeGeoStyle.values) {
        const obj = shape(geo, 1.15, 1)
        const id = projectionRevision(obj.type, Mat.Translate(obj.x, obj.y).rotate(obj.rotation),
            obj.props, undefined, 'stripes')
        const before = project(obj, id)
        expect(before.renderRevision).toBe(id)
        const after = colored(project(obj)), prior = colored(before)
        expect(prior.every(s => s.points.length === 2)).toBe(true)
        expect(rows(after)).toEqual(rows(prior))
        expect(after.length).toBeLessThanOrEqual(prior.length)
    }
    const long = shape('rectangle', 1.15, 1, 1000)
    const old = colored(project(long, '305be78a'))
    const current = colored(project(long))
    expect(hashStrokes(old)).toBe('2:b45bbd9f')
    expect(old).toHaveLength(500)
    expect(current).toHaveLength(125)
    expect(current.every(s => s.points.length === 8)).toBe(true)
    expect(rows(current)).toEqual(rows(old))
    // Already representable 200 × 200 tile fill remains one stroke per dash.
    const ordinary = project(shape('rectangle', 200, 1, 200))
    expect(ordinary.renderRevision).toBe('9badbb82')
    expect(colored(ordinary)).toHaveLength(1875)
    expect(hashStrokes(colored(ordinary))).toBe('2:df270fd')
})

test('a slot through one hatch cannot connect the two pieces on opposite sides', () => {
    const bar = (a: number, b: number) => [{ x: a, y: 0 }, { x: b, y: 0 }, { x: b, y: 32 }, { x: a, y: 32 }]
    const toRm = (p: Xy) => ({ x: p.x / RM_SCALE, y: p.y / RM_SCALE })
    const lines = shapeFill([bar(0, 0.49), bar(0.66, 1.15)], 'pattern', 'blue', 1, toRm,
        'evenodd', 'narrow', true).flatMap(part => part.strokes.filter(s => s.argb === ink))
    const sides = new Set<string>()
    for (const s of lines) {
        const pts = projectedLine(s).points
        const radius = pts[0]!.width * RM_SCALE / 8
        const left = pts[0]!.x * RM_SCALE < 0.5
        sides.add(left ? 'left' : 'right')
        for (const p of pts) {
            if (left) expect(p.x * RM_SCALE + radius).toBeLessThanOrEqual(0.49)
            else expect(p.x * RM_SCALE - radius).toBeGreaterThanOrEqual(0.66)
        }
    }
    expect(sides.size).toBe(2)
})
