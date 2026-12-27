import { test, expect } from 'bun:test'
import { Mat } from 'tldraw'
import { RM_SCALE, polylineToPoints } from '@weft/rm-ink'
import { clipGeoLabel, maskLabel } from './label-mask'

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

test('the inside clip keeps real dots and splits returns through a rotated label boundary', () => {
    for (const angle of [0, 0.31, Math.PI / 2, Math.PI * 1.67]) {
        const transform = Mat.Translate(-78, 61).rotate(angle)
        const line = (...xs: number[]) => ({
            color: 'red', argb: 0xffaa9988, points: polylineToPoints(xs.map(x => {
                const p = transform.applyToPoint({ x, y: 9 })
                return { x: p.x / RM_SCALE, y: p.y / RM_SCALE }
            }), { width: 11 }),
        })
        const dot = line(11)
        const retained = line(1, 5, 17)
        const clipped = clipGeoLabel([line(-3), line(-4, 8, 23, 22, 10, 5, -3), dot, retained, line(22, 33)],
            transform, 20, 15)
        expect(clipped.map(stroke => stroke.points.map(point => {
            expect(stroke.argb).toBe(0xffaa9988)
            expect(point.width).toBe(11)
            return Math.round(Mat.applyToPoint(Mat.Inverse(transform), { x: point.x * RM_SCALE, y: point.y * RM_SCALE }).x) || 0
        }))).toEqual([[0, 8, 20], [20, 10, 5, 0], [11], [1, 5, 17]])
        expect(clipped[2]).toBe(dot)
        expect(clipped[3]).toBe(retained)
    }
})
