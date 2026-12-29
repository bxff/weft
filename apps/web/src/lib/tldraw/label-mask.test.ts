import { test, expect } from 'bun:test'
import { Mat } from 'tldraw'
import { Pen } from '@weft/rm-format'
import { RM_SCALE, polylineToPoints, projectedLine, type Xy } from '@weft/rm-ink'
import { clipGeoLabel, maskLabel } from './label-mask'

test('an existing untrimmed projection reproduces centerline cuts at a rounded corner', () => {
    const points = polylineToPoints([{ x: -4, y: 0 }, { x: 44, y: 0 }], { width: 1 })
    const strokes = maskLabel([{ points, color: 'black' }], Mat.Translate(0, 0), { x: 0, y: 0, w: 20, h: 10 }, 3.5, true)
    expect(strokes).toHaveLength(2)
    expect(strokes[0]!.points.at(-1)!.x * RM_SCALE).toBeCloseTo(3.5)
    expect(strokes[1]!.points[0]!.x * RM_SCALE).toBeCloseTo(16.5)
})

test('an existing untrimmed projection reproduces rotated centerline cuts without a cover stroke', () => {
    const transform = Mat.Translate(-70, 23).rotate(Math.PI / 3)
    const points = (xs: number[], y: number) => polylineToPoints(xs.map(x => {
        const v = Mat.applyToPoint(transform, { x, y })
        return { x: v.x / RM_SCALE, y: v.y / RM_SCALE }
    }), { width: 25 })
    const strokes = [points([0, 70, 130, 200], 55), points([130, 190], 50), points([0, 200], 80)]
        .map(points => ({ points, color: 'blue' }))
    const clipped = maskLabel(strokes, transform, { x: 60, y: 40, w: 80, h: 25 }, 0, true)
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

test('caps are tangent to a label face after an oblique cut at every weight, pose and direction', () => {
    for (const angle of [0, 0.09, -0.93, Math.PI / 2]) {
        const pose = Mat.Translate(-185, 105).rotate(angle)
        const native = (x: number, y: number) => {
            const p = pose.applyToPoint({ x, y })
            return { x: p.x / RM_SCALE, y: p.y / RM_SCALE }
        }
        const local = (p: Xy) => Mat.applyToPoint(Mat.Inverse(pose), { x: p.x * RM_SCALE, y: p.y * RM_SCALE })
        for (const width of [1, 13, 22, 31, 63, 157]) for (const slope of [0, 0.75, -1.7]) for (const dir of [1, -1]) {
            const points = polylineToPoints([-95, 0, 95].map(t => native(t * dir, t * dir * slope)), { width })
            const cut = maskLabel([{ points, pen: Pen.FINELINER_2, color: 'blue', argb: 0xff4465e9 }], pose,
                { x: -20, y: -80, w: 40, h: 160 }, 3.5)
            expect(cut).toHaveLength(2)
            expect(cut[0]!.points[0]).toMatchObject({ x: points[0]!.x, y: points[0]!.y })
            expect(cut[1]!.points.at(-1)).toMatchObject({ x: points.at(-1)!.x, y: points.at(-1)!.y })
            for (const [i, stroke] of cut.entries()) {
                expect(stroke.argb).toBe(0xff4465e9)
                expect(stroke.points).toHaveLength(2)
                const point = stroke.points[1 - i]!
                expect(point.width).toBe(width)
                const p = local(point)
                const expected = (i ? dir : -dir) * (20 + width * RM_SCALE / 8)
                expect(p.x).toBeCloseTo(expected, 7)
                expect(p.y).toBeCloseTo(expected * slope, 7)
                // The native writer rounds each coordinate to the nearest hundredth.
                const q = local(projectedLine(stroke).points[1 - i]!)
                expect(Math.abs(q.x - expected)).toBeLessThanOrEqual(Math.SQRT2 * 0.005 * RM_SCALE + 1e-8)
            }
        }
    }
})

test('the first usable cap center at a rounded corner lies on the expanded circle', () => {
    const pose = Mat.Translate(-9, 4).rotate(1.1)
    const radius = 6, offset = 1.15, angle = 0.63
    const at = (distance: number) => {
        const p = pose.applyToPoint({ x: radius - distance * Math.cos(angle) - offset * Math.sin(angle),
            y: radius - distance * Math.sin(angle) + offset * Math.cos(angle) })
        return { x: p.x / RM_SCALE, y: p.y / RM_SCALE }
    }
    for (const width of [1, 19, 63]) {
        const points = polylineToPoints([at(40), at(6), at(5), at(3)], { width })
        const result = maskLabel([{ points, color: 'red' }], pose, { x: 0, y: 0, w: 14, h: 33 }, radius)
        expect(result).toHaveLength(1)
        const cap = result[0]!.points.at(-1)!
        const expected = at(Math.sqrt((radius + width * RM_SCALE / 8) ** 2 - offset ** 2))
        expect(cap.x).toBeCloseTo(expected.x, 7)
        expect(cap.y).toBeCloseTo(expected.y, 7)
    }
})

test('curve vertices, returns and tiny remnants are clipped only at new cut ends', () => {
    const box = { x: 0, y: -20, w: 20, h: 40 }
    const stroke = (...xs: number[]) => ({ color: 'violet', points: polylineToPoints(xs.map(x => ({ x, y: 0 })), { width: 24 }) })
    const clip = (...input: ReturnType<typeof stroke>[]) => maskLabel(input, Mat.Identity(), box, 3.5)
    const near = stroke(-8, -0.4), tap = stroke(-0.1)
    expect(clip(near, tap, stroke(1))).toEqual([near, tap])
    expect(clip(near)[0]).toBe(near)
    // An existing vertex exactly one radius from the mask must not be doubled.
    expect(clip(stroke(-8, -3, 0, 1))[0]!.points.map(p => p.x)).toEqual([-8, -3])
    expect(clip(stroke(-10, 5, -2, 5, -8, 5)).map(s => projectedLine(s).points.map(p => p.x)))
        .toEqual([[-10, -3], [-3, -8, -3]])
    expect(clip(stroke(-2, 5), stroke(-3.004, 5), stroke(1, 5))).toEqual([])
    expect(clip(stroke(-3.006, 5)).map(s => projectedLine(s).points.map(p => p.x))).toEqual([[-3.01, -3]])
    const curve = [{ x: -15, y: 7 }, { x: -6, y: 3 }, { x: -2, y: 7 }, { x: -1, y: 9 }, { x: 1, y: 8 }]
    for (const path of [curve, [...curve].reverse()]) {
        const result = clip({ color: 'violet', points: polylineToPoints(path, { width: 24 }) })
        const coords = projectedLine(result[0]!).points.map(p => [p.x, p.y])
        const expected = [[-15, 7], [-6, 3], [-3, 6]]
        expect(coords).toEqual(path === curve ? expected : expected.reverse())
    }
})

test('a sampled semicircle entering and leaving one face retains its outer arc on both sides', () => {
    const radius = 16, segments = 128
    const arc = Array.from({ length: segments + 1 }, (_, i) => {
        const t = Math.PI * (i / segments - 0.5)
        return { x: -12 + radius * Math.cos(t), y: radius * Math.sin(t) }
    })
    const box = { x: 0, y: -20, w: 20, h: 40 }
    for (const width of [8, 24, 64]) {
        const points = polylineToPoints(arc, { width })
        const cut = maskLabel([{ color: 'blue', points }], Mat.Identity(), box, 3.5)
        expect(cut).toHaveLength(2)
        for (const [i, stroke] of cut.entries()) {
            const p = stroke.points.at(i ? 0 : -1)!
            expect(p.x).toBeCloseTo(-width / 8, 8)
            expect(Math.sign(p.y)).toBe(i ? 1 : -1)
            // Every retained point lies on an original chord of this arc.
            for (const v of stroke.points) {
                const d = Math.hypot(v.x + 12, v.y)
                expect(d).toBeGreaterThanOrEqual(radius * Math.cos(Math.PI / (2 * segments)) - 1e-8)
                expect(d).toBeLessThanOrEqual(radius + 1e-8)
                expect(v.x + width / 8).toBeLessThanOrEqual(1e-8)
            }
        }
    }
})

test('clipping a tapered letter preserves interior widths and interpolates at both rotated cuts', () => {
    const t = Mat.Translate(-25, 12).rotate(0.4)
    const points = polylineToPoints([-5, 5, 15, 25].map(x => {
        const p = t.applyToPoint({ x, y: 7 })
        return { x: p.x / RM_SCALE, y: p.y / RM_SCALE }
    }), { width: 1 })
    for (const [i, p] of points.entries()) p.width = [2, 10, 4, 20][i]!
    const ink = { points, color: 'green', pen: Pen.FINELINER_2, argb: 0xff112233 }
    const pieces = clipGeoLabel([ink], t, 20, 15)
    expect(pieces).toHaveLength(1)
    expect(pieces[0]!.points.map(p => p.width)).toEqual([6, 10, 4, 12])
    expect(pieces[0]!.pen).toBe(ink.pen)
    expect(pieces[0]!.argb).toBe(ink.argb)
    expect(points.map(p => p.width)).toEqual([2, 10, 4, 20])
})
