import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { ArrowShapeUtil, Mat, DEFAULT_THEME, DefaultColorStyle, GeoShapeUtil, getColorValue, NoteShapeUtil, toRichText } from 'tldraw'
import { RM_SCALE } from '@weft/rm-ink'
import { hashStrokes } from '../../../../../packages/sync-engine/src/apply-ops'
import { createHeadlessProjector } from './headless-projection'
import { projectionRevision } from './shape-projection'
import { paperColor } from './native-paint'

const origin = { id: 'shape:example', x: 15, y: -6, rotation: Math.PI / 2 }

test('line order is determined by tldraw indices, then transformed once into page ink', () => {
    const project = createHeadlessProjector(() => { throw Error('Unexpected font request') })
    const points = {
        a3: { id: 'a3', index: 'a3', x: 70, y: 45 },
        a1: { id: 'a1', index: 'a1', x: 0, y: 0 },
        a2: { id: 'a2', index: 'a2', x: 70, y: 0 },
    }
    const props = { spline: 'line', scale: 1, dash: 'solid', size: 'm', color: 'black', points }
    const line = { ...origin, type: 'line' as const, props }
    const { parts, renderRevision } = project(line)
    expect(parts.map(p => p.partKey)).toEqual(['contour:0'])
    const ink = parts[0]!.strokes[0]!.points.map(p => [Math.round(p.x * RM_SCALE), Math.round(p.y * RM_SCALE)])
    expect(ink[0]).toEqual([15, -6])
    expect(ink).toContainEqual([15, 64])
    expect(ink.at(-1)).toEqual([-30, 64])
    expect(project({ ...line, rotation: 0 }).renderRevision).not.toBe(renderRevision)
})

test('plain text uses the regular face once, with stable glyph keys across TipTap hydration', () => {
    const reads: string[] = []
    const project = createHeadlessProjector(family => {
        reads.push(family)
        const path = new URL('../../../static/fonts/projection/WeftOverlaySans.woff', import.meta.url)
        return Uint8Array.from(readFileSync(path)).buffer
    })
    const props = {
        richText: toRichText('Hi\nA'), font: 'sans', size: 'm', color: 'black', scale: 1,
        autoSize: true, textAlign: 'start', w: 8,
    }
    const shape = { ...origin, type: 'text' as const, props }
    const result = project(shape)
    expect(result.parts.map(p => p.partKey)).toEqual(['glyph:0', 'glyph:1', 'glyph:3'])
    expect(result.parts.map(p => p.strokes.length)).toEqual([1, 2, 1])
    // Accepted scanline geometry from 522e142f must still verify, including
    // the separate dot. A forged revision must not select the old writer.
    const old = project(shape, '769d6a00')
    expect(old.renderRevision).toBe('769d6a00')
    expect(old.parts.map(p => hashStrokes(p.strokes))).toEqual(['2:8acda574', '2:a4720612', '2:c11b2f64'])
    expect(result.renderRevision).not.toBe(old.renderRevision)
    expect(project(shape, '769d6a01')).toEqual(result)
    const richText = { ...props.richText, attrs: { dir: 'auto' } }
    expect(project({ ...shape, props: { ...props, richText } })).toEqual(result)
    expect(reads).toEqual(['sans'])
})

test('pre-join solids retain exact fill hashes on verification, with and without compact text', () => {
    const project = createHeadlessProjector(() => Uint8Array.from(readFileSync(
        new URL('../../../static/fonts/ShantellSans.ttf', import.meta.url),
    )).buffer)
    const make = (label: string, geo: 'diamond' | 'rectangle') => ({
        id: 'shape:sample', x: 0, y: 0, rotation: 0, type: 'geo' as const, props: {
            ...GeoShapeUtil.prototype.getDefaultProps(), geo, w: 200, h: 200, fill: 'fill',
            dash: 'none', color: 'black', richText: toRichText(label),
        },
    })
    for (const [label, revision] of [['', '9a441aa0'], ['Bio', '89274e89']] as const) {
        const shape = make(label, 'diamond')
        const old = project(shape, revision)
        expect(old.renderRevision).toBe(revision)
        expect(old.parts.map(p => hashStrokes(p.strokes))).toEqual([
            '2:b5e18960', '2:e5c47368', '2:9d538c12', '2:666a6cf9',
            ...label ? ['2:435509b6', '2:f914aae6', '2:634fcf9f'] : [],
        ])
        const current = project(shape)
        expect(current.renderRevision).not.toBe(revision)
        expect(current.parts.filter(p => p.partKey.startsWith('fill:')).flatMap(p => p.strokes)).toHaveLength(2)
        expect(current.parts.filter(p => p.partKey.startsWith('label:'))).toEqual(old.parts.slice(4))
        expect(project(shape, 'abcdef01')).toEqual(current)
        expect(project(make(label, 'rectangle')).renderRevision).toBe(label ? '647721f0' : '3f6e5b7a')
    }
})

test('CLI geometry checks full letter width, including side bearings after rotation', () => {
    const project = createHeadlessProjector(() => Uint8Array.from(readFileSync(
        new URL('../../../static/fonts/projection/WeftOverlaySans.woff', import.meta.url),
    )).buffer)
    for (const rotation of [0, 0.91, Math.PI / 2]) for (const [letter, height] of [['O', 34], ['!', 33]] as const) {
        const shape = (h: number) => ({
            ...origin, rotation, type: 'geo' as const, props: { ...GeoShapeUtil.prototype.getDefaultProps(),
                geo: 'rectangle', font: 'sans', size: 'xl', dash: 'solid', fill: 'none', w: 120, h, richText: toRichText(letter) },
        })
        // The entire center path fits the shorter box. Its ink does not.
        expect(() => project(shape(height * RM_SCALE))).toThrow(/clipped/)
        expect(project(shape(60)).parts.map(p => p.partKey)).toContain('label:glyph:0')
    }
})

test('note, outline and label paint keep the SDK colors even where the old pen palette collided', () => {
    const project = createHeadlessProjector(() => {
        const path = new URL('../../../static/fonts/projection/WeftOverlaySans.woff', import.meta.url)
        return Uint8Array.from(readFileSync(path)).buffer
    })
    const pens = (type: 'geo' | 'note', color: string, labelColor: string, fill = 'solid', text = 'Hi') => {
        const defaults = type === 'geo'
            ? { ...GeoShapeUtil.prototype.getDefaultProps(), fill }
            : NoteShapeUtil.prototype.getDefaultProps()
        const props = { ...defaults, font: 'sans', richText: toRichText(text), color, labelColor }
        const { parts } = project({ ...origin, type, props })
        const paint = (key: string) => parts.find(p => p.partKey.startsWith(key))?.strokes[0]?.argb
        return [paint('fill:'), paint('contour:'), paint('label:glyph:')]
    }
    const palette = DEFAULT_THEME.colors.light
    const value = (color: string, variant: Parameters<typeof getColorValue>[2]) =>
        Number.parseInt('ff' + getColorValue(palette, color, variant).slice(1), 16)
    for (const color of DefaultColorStyle.values) {
        const solid = value(color, 'solid')
        expect(pens('geo', color, color)).toEqual([value(color, 'semi'), solid, solid])
        expect(pens('geo', color, color, 'fill')).toEqual([value(color, 'fill'), solid, solid])
        expect(pens('geo', color, color, 'solid', '')).toEqual([value(color, 'semi'), solid, undefined])
        expect(pens('note', color, 'black')).toEqual([value(color, 'noteFill'), undefined, value(color, 'noteText')])
        for (const label of DefaultColorStyle.values) {
            expect(pens('geo', color, label)).toEqual([value(color, 'semi'), solid, value(label, 'solid')])
            if (label !== 'black') {
                expect(pens('note', color, label)).toEqual([value(color, 'noteFill'), undefined, value(label, 'fill')])
            }
        }
    }
    for (const [type, color, label] of [
        ['geo', 'black', 'grey'], ['geo', 'violet', 'light-violet'], ['geo', 'blue', 'light-blue'],
        ['note', 'black', 'yellow'], ['note', 'light-red', 'light-red'],
    ] as const) {
        const [background, , glyph] = pens(type, color, label)
        expect(background).not.toBe(glyph)
    }
})

function expectJoinedHeads(current: ReturnType<ReturnType<typeof createHeadlessProjector>>, prior: typeof current) {
    const paper = (projection: typeof current) => projection.parts.flatMap(p => p.strokes.filter(s => s.argb === paperColor))
    const rest = (projection: typeof current) => projection.parts.flatMap(p => p.strokes.filter(s => s.argb !== paperColor))
    const samples = (projection: typeof current) => paper(projection).flatMap(s => s.points.map(
        p => [p.x, p.y, p.width, p.pressure].join(','))).sort()
    expect(rest(current)).toEqual(rest(prior))
    expect(samples(current)).toEqual(samples(prior))
    expect(paper(current).length).toBeLessThan(paper(prior).length)
}

test('labeled arrows reproduce past shaft and glyph revisions while compacting new text', () => {
    const project = createHeadlessProjector(() =>
        Uint8Array.from(readFileSync(new URL('../../../static/fonts/ShantellSans.ttf', import.meta.url))).buffer)
    const input = { id: 'shape:cap', type: 'arrow' as const, x: -42, y: 16, rotation: 0.31, props: {
        ...ArrowShapeUtil.prototype.getDefaultProps(), start: { x: 0, y: 0 }, end: { x: 280, y: 0 },
        color: 'blue', labelColor: 'red', dash: 'solid', size: 'l', font: 'draw', richText: toRichText('Hello'),
    } }
    // Keys and centerline endpoints measured on b8146c2f before cap compensation.
    const previous = project(input, 'b07d0ef9')
    expect(previous.renderRevision).toBe('b07d0ef9')
    expect(previous.parts[0]!.strokes[0]!.points.at(-1)!.x).toBeCloseTo(88.404358934, 7)
    const revised = project(input)
    expect(revised.renderRevision).not.toBe(previous.renderRevision)
    expect(project(input, 'unrelated')).toEqual(revised)
    expect(project(input, revised.renderRevision)).toEqual(revised)
    const capped = project(input, 'f8014133')
    expect(capped.renderRevision).toBe('f8014133')
    expect(capped.parts.slice(2)).toEqual(previous.parts.slice(2))
    expect(revised.parts.slice(0, 3)).toEqual(capped.parts.slice(0, 3))
    expect(revised.parts.slice(3).map(p => p.partKey)).toEqual(previous.parts.slice(3).map(p => p.partKey))
    expect(revised.parts.slice(3).every(p => p.strokes.length === 1)).toBe(true)
    expect(revised.parts[2]!.strokes[0]!.argb).toBe(0xff4465e9)
    expect(revised.parts[3]!.strokes[0]!.argb).toBe(0xffe03131)
    for (let i = 0; i < 2; i++) {
        const a = previous.parts[i]!.strokes[0]!.points[1 - i]!, b = revised.parts[i]!.strokes[0]!.points[1 - i]!
        expect(Math.hypot(b.x - a.x, b.y - a.y)).toBeCloseTo(a.width / 8, 7)
    }
    const cleared = { ...input, props: { ...input.props, richText: toRichText('') } }
    expect(project(cleared).renderRevision).toBe('21aea665')
    const blank = { ...input, props: { ...input.props, richText: toRichText('    ') } }
    expect(project(blank, 'ec06c379').renderRevision).toBe('ec06c379')
    expect(project(blank).renderRevision).not.toBe('ec06c379')
    const transform = Mat.Translate(input.x, input.y).rotate(input.rotation)
    const filled = { ...input, props: { ...input.props, arrowheadStart: 'triangle', arrowheadEnd: 'diamond', fill: 'pattern' } }
    const oldKey = projectionRevision('arrow', transform, filled.props, undefined, true)
    const unmasked = (ink: ReturnType<typeof project>) => ink.parts.filter(p => !['contour:0', 'contour:1'].includes(p.partKey))
    const scanlines = project(filled, '931b5dab')
    expect(scanlines.renderRevision).toBe('931b5dab')
    expect(unmasked(scanlines)).toEqual(unmasked(project(filled, oldKey)))
    const body = (ink: ReturnType<typeof project>) => ink.parts.filter(p => !p.partKey.startsWith('label:'))
    const separate = project(filled, 'e50bf3f5')
    expect(separate.renderRevision).toBe('e50bf3f5')
    expect(body(separate)).toEqual(body(scanlines))
    expectJoinedHeads(project(filled), separate)
    const noShaft = { ...filled, props: { ...filled.props, dash: 'none' } }
    // Verify both earlier detail passes even when there is no shaft.
    const filtered = project(noShaft, 'd8cfc9ac')
    expect(filtered.renderRevision).toBe('d8cfc9ac')
    const separateHeads = project(noShaft, '8d344984')
    expect(separateHeads.renderRevision).toBe('8d344984')
    expect(body(separateHeads)).toEqual(body(filtered))
    expectJoinedHeads(project(noShaft), separateHeads)
    expect(project(noShaft, 'd726728d').renderRevision).toBe('d726728d')
})

test('old head details and label cuts are independently reproducible when both apply', () => {
    const project = createHeadlessProjector(() =>
        Uint8Array.from(readFileSync(new URL('../../../static/fonts/ShantellSans.ttf', import.meta.url))).buffer)
    const input = { id: 'shape:cap', type: 'arrow' as const, x: 0, y: 0, rotation: 0, props: {
        ...ArrowShapeUtil.prototype.getDefaultProps(), start: { x: 0, y: 0 }, end: { x: 80, y: 24 },
        arrowheadEnd: 'triangle', dash: 'solid', fill: 'fill', richText: toRichText('Hi'),
    } }
    // Independent outputs from the original, cap-only and detail-only projectors.
    for (const [key, detail, shaft] of [
        ['54668937', '2:f5f7ab34', '2:b17c7fea'],
        ['3baf2b95', '2:f5f7ab34', '2:15cb2749'],
        ['aa94d53c', '2:10310e14', '2:b17c7fea'],
        ['9156e4de', '2:10310e14', '2:15cb2749'],
    ] as const) {
        const verified = project(input, key)
        expect(verified.renderRevision).toBe(key)
        expect(verified.parts.slice(-2).map(p => hashStrokes(p.strokes))).toEqual(['2:1c9846cb', '2:dab2e7b2'])
        const hash = (part: string) => hashStrokes(verified.parts.find(p => p.partKey === part)!.strokes)
        expect(hash('fill:1')).toBe(detail)
        expect(hash('contour:0')).toBe(shaft)
    }
})

test('dotted checks use the mounted endpoint while verifying the historical contour against its own key', () => {
    const project = createHeadlessProjector(() => { throw Error('Unexpected font') })
    const transform = Mat.Translate(origin.x, origin.y).rotate(origin.rotation)
    const base = { ...GeoShapeUtil.prototype.getDefaultProps(), w: 65.36, h: 41, scale: 1.125, size: 'xl' as const,
        geo: 'check-box' as const, dash: 'dotted' as const, fill: 'none' as const }
    const check = { ...origin, type: 'geo' as const, props: base }
    const key = projectionRevision('geo', transform, base, undefined, true)
    const old = project(check, key)
    const current = project(check)
    expect(old.renderRevision).toBe(key)
    expect(current.renderRevision).not.toBe(key)
    expect(old.parts.length).toBe(current.parts.length + 1)
    expect(old.parts.slice(0, -1)).toEqual(current.parts)
    for (const props of [{ ...base, geo: 'rectangle' as const }, { ...base, dash: 'solid' as const }]) {
        expect(project({ ...check, props }).renderRevision).toBe(projectionRevision('geo', transform, props, undefined, true))
    }
})

test('a pattern clipped to the rims of two heads keeps earlier fill, shaft and label ownership verifiable', () => {
    const project = createHeadlessProjector(() =>
        Uint8Array.from(readFileSync(new URL('../../../static/fonts/ShantellSans.ttf', import.meta.url))).buffer)
    // Digests from before the additional hatch pass, with and without a label.
    for (const [label, key, shaft] of [['', '8e8b04fe', '2:c01b3be3'], ['Ab', '93dad24a', '2:59d0ee4b']] as const) {
        const input = { ...origin, id: 'shape:tip', type: 'arrow' as const, props: {
            ...ArrowShapeUtil.prototype.getDefaultProps(), start: { x: 0, y: 0 }, end: { x: 159.9025323230553, y: 5.583919472400155 },
            arrowheadStart: 'triangle', arrowheadEnd: 'dot', fill: 'pattern', size: 's', dash: 'solid', color: 'blue',
            scale: 1.4, richText: toRichText(label),
        } }
        const previous = project(input, key)
        const current = project(input)
        expect(previous.renderRevision).toBe(key)
        expect(previous.parts.slice(0, 5).map(p => hashStrokes(p.strokes))).toEqual([
            '2:b12894af', '2:92994420', '2:e64aeb4b', '2:ebad7bd7', shaft,
        ])
        expect(current.renderRevision).not.toBe(key)
        expect(project(input, current.renderRevision)).toEqual(current)
        const hatches = current.parts.filter(part => part.strokes.some(s => s.argb === 0xff6681ee))
        expect(hatches).toHaveLength(2)
        // Check old and new paint independently of consecutive fill part numbers.
        const prior = project(input, label ? 'c199b660' : '38dca7e6')
        expect(prior.renderRevision).toBe(label ? 'c199b660' : '38dca7e6')
        expect(prior.parts.filter(p => !p.strokes.some(s => s.argb === 0xff6681ee)).map(p => hashStrokes(p.strokes)))
            .toEqual(previous.parts.map(p => hashStrokes(p.strokes)))
        const body = (ink: typeof current) => ink.parts.filter(p => !p.partKey.startsWith('label:'))
        const revision = label ? '14c82720' : '38dca7e6'
        const separate = project(input, revision)
        expect(separate.renderRevision).toBe(revision)
        expect(body(separate)).toEqual(body(prior))
        const oldKey = label ? 'd392dd0d' : '778edf7b'
        const stripes = project(input, oldKey)
        expect(stripes.renderRevision).toBe(oldKey)
        expectJoinedHeads(stripes, separate)
        const colored = (v: typeof current) => v.parts.flatMap(p => p.strokes.filter(s => s.argb === 0xff6681ee))
        const other = (v: typeof current) => v.parts.filter(p => p.strokes.every(s => s.argb !== 0xff6681ee))
        const points = (v: typeof current) => colored(v).flatMap(s => s.points.map(p => [p.x, p.y, p.width].join('/'))).sort()
        expect(hashStrokes(colored(stripes))).toBe('2:ffbf483a')
        expect(colored(stripes)).toHaveLength(10)
        expect(colored(current)).toHaveLength(8)
        expect(points(current)).toEqual(points(stripes))
        expect(other(current)).toEqual(other(stripes))
        if (label) expect(current.parts.slice(-2).map(p => p.strokes.length)).toEqual([1, 1])
    }
})
