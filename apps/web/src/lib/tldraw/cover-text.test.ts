import { expect, test } from 'bun:test'
import { createRootText, insertText, linearizeRootText, RmDocument, setParagraphStyle } from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink'
import { renderCover } from '../cover-render'
import { StudioController } from './controller'
import { DeviceTextShapeUtil, type DeviceTextShape } from './DeviceTextShapeUtil'
import { paragraphsToRichText } from './device-text-richtext'
import { buildSvgLines } from './device-text-svg'
import { MARKER_BASELINE_DROP_INK } from './text-metrics'

function numberedColumn() {
    const opts = { authorUuid: '10010010-aaaa-4000-bbbb-000000000001' }
    const doc = RmDocument.empty(opts.authorUuid)
    createRootText(doc, { posX: 0, posY: 0, width: 115 })
    insertText(doc, null, [...Array(9).fill('rv'), 'rv rv rv rv', '', 'e\u0301', 'rv'].join('\n'), opts)
    linearizeRootText(doc.rootTextBlock!.text).forEach(({ startId }, i) =>
        setParagraphStyle(doc, startId, i < 10 || i === 12 ? 10 : 1, opts))
    return RmDocument.parse(doc.serialize(), { strictFraming: true })
}

test('numbered hit boxes and indicator follow the actual marker, including negative positions', () => {
    const doc = numberedColumn()
    const before = doc.serialize()
    let shape!: DeviceTextShape
    const editor = {
        getShape: () => shape, getEditingShapeId: () => null, getCurrentPageId: () => 'page:test',
        getSortedChildIdsForParent: () => [], createShape: (record: DeviceTextShape) => { shape = record },
    }
    Object.assign(Object.create(StudioController.prototype), {
        editor, opts: {}, textCommands: [], session: { document: doc, visibleText: doc.rootTextBlock!.text },
        textHistory: { observe() {} }, remote: (fn: () => void) => fn(), layoutGen: 0,
    }).syncDeviceTextShape()
    const rows = buildSvgLines(shape.props.richText, 115)
    const tenth = rows[9]!, wrap = rows[10]!
    expect(tenth.marker?.text).toBe('10.')
    expect(tenth.startX).toBe(-4)
    expect(wrap.marker).toBeUndefined()
    expect(wrap.startX).toBe(52)
    expect(rows.at(-1)!.startX).toBe(15)
    const util = Object.assign(Object.create(DeviceTextShapeUtil.prototype), { editor })
    const geometry = util.getGeometry(shape)
    const hit = (index: number, x: number) =>
        geometry.hitTestPoint({ x: x * RM_SCALE, y: (rows[index]!.top + 20) * RM_SCALE }, 0, true)
    expect(hit(9, -2)).toBe(true)
    expect(hit(9, -6)).toBe(false)
    expect(hit(10, 10)).toBe(false)
    expect(hit(10, 54)).toBe(true)
    expect(hit(rows.length - 3, 4.5)).toBe(false)
    expect(util.indicator(shape).props.x).toBe(-12 * RM_SCALE)
    expect(doc.serialize()).toEqual(before)
})

test('the cover uses fitted outlines, separate number pens and whole graphemes', async () => {
    const doc = numberedColumn()
    const text = doc.rootTextBlock!.text
    const rows = buildSvgLines(paragraphsToRichText(linearizeRootText(text)), text.width)
    const paint: { value: string; x: number; y: number; scale: number }[] = []
    const stack: number[] = []
    let scale = 1
    const ctx = {
        save() { stack.push(scale) }, restore() { scale = stack.pop()! },
        scale(x: number, y: number) { expect(y).toBe(1); scale *= x },
        fillText(value: string, x: number, y: number) { paint.push({ value, x: x * scale, y, scale }) },
        getImageData: () => ({ data: Uint8ClampedArray.of(255, 255, 255, 255) }),
        measureText: () => ({ width: 10 }), fillRect() {}, translate() {}, setTransform() {}, drawImage() {},
    }
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
    try {
        Object.defineProperty(globalThis, 'document', { configurable: true, value: {
            createElement: () => ({ getContext: () => ctx }), fonts: { load: async () => [] },
        } })
        await renderCover({ doc } as Parameters<typeof renderCover>[0], async () => undefined, new AbortController().signal)
    } finally {
        if (previous) Object.defineProperty(globalThis, 'document', previous)
        else Reflect.deleteProperty(globalThis, 'document')
    }
    const tenth = rows[9]!.y
    const counter = paint.filter(p => p.y === tenth + MARKER_BASELINE_DROP_INK)
    expect(counter.map(p => p.value)).toEqual(['1', '0', '.'])
    expect(counter.map(p => p.x)).toEqual([-4, 9.4375, 28.890625])
    const [r, v] = paint.filter(p => p.y === tenth)
    expect(r!.x).toBeCloseTo(52, 9)
    expect(v!.x).toBeCloseTo(63.515625, 9)
    expect(r!.scale).toBeLessThan(1)
    expect(paint.filter(p => p.value === 'e\u0301')).toHaveLength(1)
    expect(stack).toHaveLength(0)
    expect(scale).toBe(1)
})
