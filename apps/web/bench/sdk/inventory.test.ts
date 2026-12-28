import { expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { display, snapshot as s } from './inventory'

const fields = Object.fromEntries(s.records.map(r => [r.kind + '.' + r.type, r.fields.map(p => p.key)]))
const choices = (name: string) => s.styles['tldraw:' + name]!.values.join(' ')
const flag = (key: string) => s.records.filter(r => r.flags.includes(key)).map(r => r.type).join(' ')

test('every shape, asset and binding has a reviewed projection category', () => {
    expect(s.version).toBe('5.7.0')
    expect(Object.keys(fields).join(' ')).toBe(
        'shape.arrow shape.bookmark shape.draw shape.embed shape.frame shape.geo shape.group shape.highlight ' +
        'shape.image shape.line shape.note shape.text shape.video shape.device-text shape.pdf-highlight ' +
        'asset.image asset.video asset.bookmark binding.arrow')
    expect(s.syncable.join(' ')).toBe('draw geo arrow line text highlight note group')
    expect(s.mimes).toEqual({ images: ['image/png', 'image/jpeg'], videos: [] })
    expect(s.baseDefaults.shape).toEqual({ x: 0, y: 0, rotation: 0, isLocked: false, opacity: 1, meta: {} })
    expect(s.constraints.opacity).toEqual([0, 0.5, 1])
    expect(s.nested.crop).toEqual(['topLeft', 'bottomRight', 'isCircle'])
    expect(s.nested.point).toEqual(['id', 'index', 'x', 'y'])
})
test('styles and picker omissions stay explicit', () => {
    const palette = 'black grey light-violet violet blue light-blue yellow orange green light-green light-red red white'
    const heads = 'arrow triangle square dot pipe diamond inverted bar none'
    expect(Object.fromEntries(Object.keys(s.styles).map(k => [k.slice(7), choices(k.slice(7))]))).toEqual({
        arrowKind: 'arc elbow', labelColor: palette, color: palette, fill: 'none semi solid pattern fill lined-fill',
        dash: 'draw solid dashed dotted none', size: 's m l xl', arrowheadStart: heads, arrowheadEnd: heads,
        font: 'draw sans serif mono', spline: 'cubic line', textAlign: 'start middle end', verticalAlign: 'start middle end',
        horizontalAlign: 'start middle end start-legacy end-legacy middle-legacy',
        geo: 'cloud rectangle ellipse triangle diamond pentagon hexagon octagon star rhombus rhombus-2 oval trapezoid arrow-right arrow-left arrow-up arrow-down x-box check-box heart',
    })
    expect(s.choices.frameColor.join(' ')).toBe(palette)
    for (const [id, style] of Object.entries(s.styles)) {
        const hidden = style.values.filter(v => !style.picker.includes(v)).join(' ')
        const gaps: Record<string, string> = { labelColor: palette, color: 'white', dash: 'none', arrowheadStart: 'pipe',
            arrowheadEnd: 'pipe', horizontalAlign: 'start-legacy end-legacy middle-legacy' }
        expect(hidden, id).toBe(gaps[id.slice(7)] ?? '')
    }
    expect(s.opacity).toEqual([0.1, 0.25, 0.5, 0.75, 1])
})
test('binding modes and segment kinds are exercised independently', () => {
    expect(fields['binding.arrow']).toEqual(['terminal', 'normalizedAnchor', 'isExact', 'isPrecise', 'snap'])
    expect(s.choices.terminal).toEqual(['start', 'end'])
    expect(s.choices.snap).toEqual(['center', 'edge-point', 'edge', 'none'])
    expect(s.bindingCases).toBe(32)
    expect(s.choices.segment).toEqual(['free', 'straight'])
    expect(s.choices.dimensions).toEqual([2, 3])
    expect(flag('canFlip')).toBe('arrow draw geo group highlight image line')
    expect(flag('canCrop')).toBe('image')
    expect(flag('isFrameLike')).toBe('frame')
})
test('text schema, metrics and UI commands use the configured renderer', () => {
    expect(Object.keys(s.text.nodes).join(' ')).toBe('paragraph bulletList doc hardBreak heading listItem orderedList text taskList taskItem')
    expect(Object.keys(s.text.marks).join(' ')).toBe('highlight link bold code italic strike underline')
    expect(s.metrics.geo.m.labelFontSize).toBe(22)
    expect(s.metrics.arrow.m.labelFontSize).toBe(20)
    expect(s.metrics.text.m.fontSize).toBe(24)
    expect(s.metrics.highlight.m.strokeWidth).toBeCloseTo(26.88)
    expect(s.colors.black.highlightSrgb).toBe('#fddd00')
    const tools = s.tools.filter(t => !s.removed.tools.includes(t.id)).map(t => t.id)
    for (const id of [...s.bar, ...s.styles['tldraw:geo']!.values]) expect(tools).toContain(id)
    expect(s.actions.find(a => a.id === 'select-white-color')?.kbd).toBe('alt+t')
    expect(s.skipTools).toContain('embed')
    expect(s.help.tools).toContain('device-text')
    expect(s.help.hints['text-header']).toBe('cmd+alt+[[1-6]]')
    expect(s.text.deviceHeadings).toEqual([1, 2, 3])
    expect(s.maxPages).toBe(1)
    expect(s.settings.note!.resizeMode).toBe('none')
    expect(s.settings.frame!.showColors).toBe(false)
    for (const { alt, ctrl, exact, ignore } of s.modifiers) {
        expect(exact).toBe(alt)
        expect(ignore).toBe(ctrl)
    }
})

test('Weft ARGB targets agree with SDK light sRGB roles before hardware conversion', async () => {
    const paint = await import(resolve('apps/web/src/lib/tldraw/native-paint.ts'))
    const argb = (hex: string, alpha = 1) => Number.parseInt(hex.slice(1), 16) + (Math.round(alpha * 255) * 2 ** 24)
    for (const [color, roles] of Object.entries(s.colors)) {
        for (const type of ['draw', 'geo', 'arrow']) {
            for (const fill of s.styles['tldraw:fill']!.values) {
                const dv = display(type, { color, fill })
                expect(paint.strokeColor(color)).toBe(argb(dv.strokeColor))
                if (fill === 'none') expect(dv.fillColor).toBe('transparent')
                else expect(paint.fillColor(color, fill)).toBe(argb(dv.fillColor))
            }
        }
        const dv = display('highlight', { color })
        const opacity = 1 - (1 - dv.underlayOpacity) * (1 - dv.overlayOpacity)
        expect(paint.highlightColor(color)).toBe(argb(roles.highlightSrgb, opacity))
        for (const labelColor of Object.keys(s.colors)) {
            const note = display('note', { color, labelColor })
            const stroke = { color: labelColor, argb: 0 }
            paint.paintLabel({ type: 'note', props: { color } }, [{ strokes: [stroke] }])
            expect(stroke.argb).toBe(argb(note.labelColor))
            expect(paint.fillColor(color, 'note')).toBe(argb(note.noteBackgroundColor))
        }
    }
    expect(() => paint.fillColor('black', 'invalid')).toThrow()
})
