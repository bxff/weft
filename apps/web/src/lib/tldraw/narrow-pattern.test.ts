import { expect, test } from 'bun:test'
import { DEFAULT_THEME, GeoShapeUtil, Mat } from 'tldraw'
import { RmDocument } from '@weft/rm-format'
import { projectedLine, RM_SCALE, type Xy } from '@weft/rm-ink'
import { hashStrokes } from '../../../../../packages/sync-engine/src/apply-ops'
import { createHeadlessProjector } from './headless-projection'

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
            expect(local).toHaveLength(2)
            expect(local[1]).not.toEqual(local[0])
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
    for (const [geo, key, hashes, separateKey] of [
        ['rectangle', 'bc719581', ['2:59fa4d95'], 'ee68fe93'],
        ['triangle', '62dc2d25', ['2:14fe8130', '2:69bf1c2f'], '44d11cbe'],
        ['star', 'c2eaa05', ['2:1e610d12', '2:6fe64c6a'], '79f9cffa'],
    ] as const) {
        const obj = shape(geo, 1.15, 1)
        const verified = project(obj, key), current = project(obj)
        expect(verified.renderRevision).toBe(key)
        expect(verified.parts.map(p => hashStrokes(p.strokes))).toEqual([...hashes])
        expect(current.renderRevision).not.toBe(key)
        const separate = project(obj, separateKey)
        expect(separate.renderRevision).toBe(separateKey)
        expect(separate.parts.slice(0, verified.parts.length)).toEqual(verified.parts)
        expect(current.parts.at(-1)).toEqual(separate.parts.at(-1))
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
