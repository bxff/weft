import {
    ArrowShapeArrowheadEndStyle, ArrowShapeArrowheadStartStyle, ArrowShapeKindStyle, b64Vecs, DefaultColorStyle,
    DefaultDashStyle, DefaultFillStyle, DefaultSizeStyle, GeoShapeGeoStyle, LineShapeSplineStyle,
} from 'tldraw'

export const kinds = ['geo', 'arrow', 'line', 'draw', 'highlight'] as const
export type Kind = typeof kinds[number]
export type Props = Record<string, unknown>
export type Step =
    | { action: 'move'; x: number; y: number }
    | { action: 'rotate'; angle: number }
    | { action: 'resize'; x: number; y: number }
    | { action: 'reopen' | 'refresh' }
    | { action: 'change'; props: Props }
    | { action: 'opacity'; opacity: number }
export type Scenario = {
    format: 1
    seed: number
    type: Kind
    initial: { x: number; y: number; rotation: number; props: Props }
    steps: Step[]
}

// Independent streams. Case N reproduces without first advancing N-1 cases.
// Each random choice is immediately materialized into the JSON replay.
class Choices {
    constructor(private state: number) {}
    unit() {
        // Mulberry32, entirely 32-bit arithmetic before the final division.
        let v = this.state = (this.state + 0x6d2b79f5) >>> 0
        v = Math.imul(v ^ (v >>> 15), v | 1)
        v ^= v + Math.imul(v ^ (v >>> 7), v | 61)
        return ((v ^ (v >>> 14)) >>> 0) / 4294967296
    }
    pick<T>(values: readonly T[]): T {
        return values[Math.floor(this.unit() * values.length)]!
    }
    coordinate(extent: number) { return Math.round((this.unit() - 0.5) * extent * 512) / 256 }
    signed() { return this.pick([-2, -1, -0.5, 0.125, 0.75, 1, 1.25, 2]) }
    angle() { return this.pick([0, Math.PI / 2, -Math.PI / 3, this.coordinate(6), 2 * Math.PI - 1e-6]) }
    length() {
        // Bias towards quantization boundaries, coincident handles, thin
        // tapers and ordinary fractional measurements.
        return this.pick([0.00009, 0.125, 0.99, 1, 1.15, 2, 8, 35, 80, 135, 198, 100 + this.coordinate(95)])
    }
    points() {
        const coincident = this.unit() < 0.15
        const count = this.pick([2, 2, 3, 4, 6])
        return Array.from({ length: count }, (_, i) => i && !coincident ?
            { x: this.coordinate(108), y: this.coordinate(75) } : { x: 0, y: 0 })
    }
}

function details(r: Choices, type: Kind): Props {
    switch (type) {
        case 'geo':
            return {
                geo: r.pick(GeoShapeGeoStyle.values), w: r.length(), h: r.length(),
                flipX: r.unit() < 0.5, flipY: r.unit() < 0.5,
            }
        case 'arrow': {
            const axis = r.unit()
            return {
                kind: r.pick(ArrowShapeKindStyle.values),
                arrowheadStart: r.pick(ArrowShapeArrowheadStartStyle.values),
                arrowheadEnd: r.pick(ArrowShapeArrowheadEndStyle.values),
                start: { x: 0, y: 0 }, end: { x: axis < 0.2 ? 0 : r.length(), y: axis > 0.7 ? 0 : r.length() },
                bend: r.pick([0, 8.5, r.coordinate(50)]), elbowMidPoint: r.pick([0, 0.25, 0.5, 0.9, 1]),
            }
        }
        case 'line':
            return {
                spline: r.pick(LineShapeSplineStyle.values),
                points: Object.fromEntries(r.points().map((point, i) => {
                    // Stable valid fractional indexes avoid the randomized SDK defaults.
                    const index = 'a' + (i + 1)
                    return [index, { id: index, index, ...point }]
                })),
            }
        case 'draw':
        case 'highlight': {
            const points = r.points().map(point => ({ ...point, z: r.pick([0, 0.1, 0.5, 0.875, 1]) }))
            return {
                segments: [{ type: r.pick(['free', 'straight']), dim: 3, path: b64Vecs.encodePoints(points, 3) }],
                isPen: r.unit() < 0.5, isComplete: true, scaleX: r.signed(), scaleY: r.signed(),
                ...(type === 'draw' && { isClosed: r.unit() < 0.5 }),
            }
        }
    }
}

function appearance(r: Choices, type: Kind): Props {
    return {
        size: r.pick(DefaultSizeStyle.values),
        color: r.pick(DefaultColorStyle.values),
        scale: r.pick([0.25, 0.75, 1, 1.125, 2]),
        ...(type !== 'highlight' && { dash: r.pick(DefaultDashStyle.values) }),
        ...(type !== 'highlight' && type !== 'line' && { fill: r.pick(DefaultFillStyle.values) }),
    }
}

export function generate(seed: number, length = 8): Scenario {
    const r = new Choices(seed)
    const type = kinds[seed % kinds.length]!
    const initial = { x: r.coordinate(190), y: 260 + r.coordinate(100), rotation: r.angle(),
        props: { ...details(r, type), ...appearance(r, type) } }
    const steps: Step[] = []
    for (let i = 0; i < length; i++) {
        switch (r.pick(['move', 'rotate', 'resize', 'style', 'geometry', 'opacity', 'refresh', 'reopen'])) {
            case 'move': steps.push({ action: 'move', x: r.coordinate(25), y: r.coordinate(30) }); break
            case 'rotate': steps.push({ action: 'rotate', angle: r.angle() }); break
            case 'resize': steps.push({ action: 'resize', x: r.signed(), y: r.signed() }); break
            case 'geometry': steps.push({ action: 'change', props: details(r, type) }); break
            case 'style': steps.push({ action: 'change', props: appearance(r, type) }); break
            case 'opacity': steps.push({ action: 'opacity', opacity: r.pick([0, 0.1, 0.25, 0.5, 0.75, 1]) }); break
            case 'refresh': steps.push({ action: 'refresh' }); break
            case 'reopen': steps.push({ action: 'reopen' }); break
        }
    }
    return { format: 1, seed, type, initial, steps }
}
