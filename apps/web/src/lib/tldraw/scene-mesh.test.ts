import { expect, test } from 'bun:test'
import { END_MARKER, PaperProPen, Pen, PenColor } from '@weft/rm-format'
import type { NativeStroke } from '@weft/rm-ink/paper-pro'
import { grainPlan } from './scene-mesh'

function stroke(tool: Pen, ...points: [number, number][]): NativeStroke {
    return {
        line: {
            kind: 'line', tool, color: PenColor.BLACK, thicknessScale: 2, startingLength: 0,
            timestamp: END_MARKER, moveId: null,
            points: points.map(([x, y]) => ({ x, y, speed: 60, direction: 0, pressure: 190, width: 64 })),
        },
    }
}

test('a retained Marker switches to native clipping and back as the page zooms', () => {
    // At 2x the mesh alone paints (66, 77) black for a 140x140 view at (-740, -130).
    const marker = stroke(
        Pen.MARKER_2,
        [408.3570861816406, 82.31582641601562],
        [401.6429138183594, 117.68417358398438],
    )
    const plan = grainPlan([
        stroke(Pen.FINELINER_2, [10, 10], [20, 20]),
        marker,
        stroke(PaperProPen.PENCIL_2, [50, 50], [90, 90]),
    ])
    expect(plan.update(1)).toBe(true)
    expect([...plan.mesh]).toEqual([0, 0, 1, 1])
    expect(plan.update(1.5)).toBe(false)
    expect(plan.update(2)).toBe(true)
    expect([...plan.mesh]).toEqual([0, 0, 0, 1])
    expect(plan.update(2)).toBe(false)
    expect(plan.update(1)).toBe(true)
    expect([...plan.mesh]).toEqual([0, 0, 1, 1])
})

test('zoom can move the seam between strokes without changing the number of meshes', () => {
    const a = stroke(Pen.MARKER_2, [405, 100], [405, 160])
    const b = stroke(Pen.MARKER_2, [540, 100], [540, 160])
    const plan = grainPlan([a, b, stroke(Pen.MARKER_2, [-20, 100], [20, 100])])
    expect(plan.strokes).toEqual([a, b])
    expect(plan.update(1.5)).toBe(true)
    expect([...plan.mesh]).toEqual([0, 1, 0, 0])
    expect(plan.update(2)).toBe(true)
    expect([...plan.mesh]).toEqual([0, 0, 1, 0])
})

test('turning the page at the same zoom changes which strokes cross a tile edge', () => {
    const plan = grainPlan([
        stroke(Pen.MARKER_2, [810, 100], [810, 140]),
        stroke(Pen.MARKER_2, [1080, 100], [1080, 140]),
        stroke(PaperProPen.PENCIL_2, [100, -1080], [140, -1080]),
        stroke(PaperProPen.PENCIL_2, [100, -810], [140, -810]),
    ])
    expect(plan.update(1)).toBe(true)
    expect([...plan.mesh]).toEqual([0, 0, 1, 0, 1])
    expect(plan.update(1, true)).toBe(true)
    expect([...plan.mesh]).toEqual([0, 1, 0, 1, 0])
    expect(plan.update(1, true)).toBe(false)
    expect(plan.update(1)).toBe(true)
    expect([...plan.mesh]).toEqual([0, 0, 1, 0, 1])
    expect(plan.update(1, false)).toBe(false)
})

test('a short segment can collapse in the projected tile when zooming out', () => {
    const mark = stroke(Pen.MARKER_2, [-7000, 5000], [-7000 + 1 / 64, 5000], [-2000, 5000])
    const plan = grainPlan([mark])
    expect(plan.update(1 / 16, true)).toBe(true)
    expect(plan.mesh[1]).toBe(1)
    expect(plan.update(1 / 256, true)).toBe(true)
    expect(plan.mesh[1]).toBe(0)
    expect(plan.update(1 / 16, true)).toBe(true)
    expect(plan.mesh[1]).toBe(1)
})

test('the full brush footprint counts at signed vertical and horizontal tile edges', () => {
    for (const tool of [Pen.MARKER_2, PaperProPen.PENCIL_2, PaperProPen.MECHANICAL_PENCIL_2]) {
        for (const scale of [1, 1.375, 1.4, 2, 3.5, 5]) {
            for (const n of [-2, -1, 0, 1, 2]) {
                const x = n * 810 / scale
                const y = n * 1080 / scale
                const plan = grainPlan([
                    stroke(tool, [x - 20, 100], [x + 20, 100]),
                    stroke(tool, [x - 7, 100], [x - 7, 140]),
                    stroke(tool, [100, y + 7], [140, y + 7]),
                    stroke(tool, [100, y - 20], [100, y + 20]),
                    stroke(tool, [x + 12, y + 12], [x + 70, y + 70]),
                ])
                expect(plan.update(scale)).toBe(true)
                expect([...plan.mesh]).toEqual([0, 0, 0, 0, 0, 1])
            }
        }
    }
})
