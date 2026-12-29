import { test, expect } from 'bun:test'
import { Mat } from 'tldraw'
import { RM_SCALE, polylineToPoints } from '@weft/rm-ink'
import { maskLabel } from './label-mask'

test('a label leaves the shaft visible outside the rounded corner', () => {
    const points = polylineToPoints([{ x: -4, y: 0 }, { x: 44, y: 0 }], { width: 1 })
    const strokes = maskLabel([{ points, color: 'black' }], Mat.Translate(0, 0), { x: 0, y: 0, w: 20, h: 10 }, 3.5)
    expect(strokes).toHaveLength(2)
    expect(strokes[0]!.points.at(-1)!.x * RM_SCALE).toBeCloseTo(3.5)
    expect(strokes[1]!.points[0]!.x * RM_SCALE).toBeCloseTo(16.5)
})

test('an arrow label clips the shaft in its own rotated space without painting white over nearby ink', () => {
    const transform = Mat.Translate(-70, 23).rotate(Math.PI / 3)
    const points = (xs: number[], y: number) => polylineToPoints(xs.map(x => {
        const v = Mat.applyToPoint(transform, { x, y })
        return { x: v.x / RM_SCALE, y: v.y / RM_SCALE }
    }), { width: 25 })
    const strokes = [points([0, 70, 130, 200], 55), points([130, 190], 50), points([0, 200], 80)]
        .map(points => ({ points, color: 'blue' }))
    const clipped = maskLabel(strokes, transform, { x: 60, y: 40, w: 80, h: 25 })
    expect(clipped.map(s => s.color)).toEqual(['blue', 'blue', 'blue', 'blue'])
    expect(clipped.map(s => s.points.map(p => Math.round(Mat.applyToPoint(Mat.Inverse(transform), {
        x: p.x * RM_SCALE, y: p.y * RM_SCALE,
    }).x) || 0))).toEqual([[0, 60], [140, 200], [140, 190], [0, 200]])
})
