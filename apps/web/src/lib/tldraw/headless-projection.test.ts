import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { GeoShapeUtil, NoteShapeUtil, toRichText } from 'tldraw'
import { RM_SCALE, tldrawColorToPenColor } from '@weft/rm-ink'
import { createHeadlessProjector } from './headless-projection'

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
    const richText = { ...props.richText, attrs: { dir: 'auto' } }
    expect(project({ ...shape, props: { ...props, richText } })).toEqual(result)
    expect(reads).toEqual(['sans'])
})

test('a label remains legible when its SDK tint and glyphs would use the same native pen', () => {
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
        const pen = (key: string) => parts.find(p => p.partKey.startsWith(key))?.strokes[0]?.color
        return [pen('fill:'), pen('contour:'), pen('label:glyph:')]
    }
    for (const [type, color, label] of [
        ['geo', 'black', 'grey'], ['geo', 'violet', 'light-violet'], ['geo', 'blue', 'light-blue'],
        ['note', 'black', 'yellow'], ['note', 'light-red', 'light-red'],
    ] as const) {
        const [background, , glyph] = pens(type, color, label)
        expect(glyph).toBe(label)
        expect(background).toBeDefined()
        expect(tldrawColorToPenColor(background!)).not.toBe(tldrawColorToPenColor(label))
    }
    expect(pens('geo', 'violet', 'violet')).toEqual(['white', 'violet', 'violet'])
    expect(pens('geo', 'violet', 'violet', 'fill')).toEqual(['violet', 'violet', 'violet'])
    expect(pens('geo', 'violet', 'violet', 'solid', '')).toEqual(['violet', 'violet', undefined])
    expect(pens('geo', 'red', 'black')).toEqual(['light-red', 'red', 'black'])
})
