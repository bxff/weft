import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { parse } from 'opentype.js'
import { textToGlyphParts } from '@weft/rm-ink'
import { richTextConfig } from './device-text-extensions'
import { getSchema, Mat, toRichText, type TLRichText, type TLShape } from 'tldraw'
import { tabularMarkerFont } from './list-markers'
import type { ProjectionFontKey } from './projection-fonts'
import { projectionKeys, projectionRevision } from './shape-projection'
import { richProjection } from './richtext-projection'
import { canonicalRichText, textFromNode } from './richtext-plain'

function rich(...content: object[]): TLRichText {
    return { type: 'doc', content }
}
const p = (text = '', marks: string[] = []) => ({
    type: 'paragraph', content: text ? [{ type: 'text', text, marks: marks.map(type => ({ type })) }] : [],
})

test('Draw list numbers change both outlines and advances without changing the paragraph face', () => {
    const load = (file: string) => parse(Uint8Array.from(readFileSync(new URL('../../../static/fonts/' + file, import.meta.url))).buffer)
    const draw = load('ShantellSans.ttf')
    const digit = draw.charToGlyph('1')
    const tabular = tabularMarkerFont(draw)
    expect(tabular.charToGlyph('1').advanceWidth).toBe(tabular.charToGlyph('8').advanceWidth)
    expect(tabular.charToGlyph('1').advanceWidth).toBeGreaterThan(digit.advanceWidth!)
    expect(tabular.charToGlyph('.').index).not.toBe(draw.charToGlyph('.').index)
    expect(tabular.charToGlyph('A').index).toBe(draw.charToGlyph('A').index)
    expect(draw.charToGlyph('1')).toBe(digit)
    const mono = load('projection/WeftOverlayMono.woff')
    expect(tabularMarkerFont(mono)).toBe(mono)
})

test('a browser range can live on either half of a composed letter, or be absent for a control', () => {
    const font = parse(Uint8Array.from(readFileSync(new URL('../../../static/fonts/ShantellSans.ttf', import.meta.url))).buffer)
    const part = (text: string, cells: number[]) => textToGlyphParts(font, { text, fontSize: 24 },
        { x: 0, y: 0, rotation: 0 }, 'black', { nib: 'fineliner', spans: cells.map(sourceIndex => ({
            text: text[sourceIndex]!, sourceIndex, x: 20, y: 0, w: 12, h: 30,
        })) })
    const composed = part('e\u0301', [0])
    expect(composed).toMatchObject([{ partKey: 'glyph:0', sourceLength: 2 }])
    expect(part('e\u0301', [1])).toEqual(composed)
    expect(part('e\u0301', [0, 1])).toEqual(composed)
    expect(part('\u200b', [])).toEqual([])
    expect(part('Å', [0])).toEqual(part('Å', [0]))
    expect(part('K', [0])).toEqual(part('K', [0]))
    expect(part('Å', [0])).not.toEqual(part('K', [0]))
})

test('direction and task edits affect every label revision, default normalization does not', () => {
    const plain = toRichText('one')
    const paragraph = plain.content[0] as object
    const dir = (dir: unknown) => rich({ ...paragraph, attrs: { dir, deviceStyle: null } })
    const tasks = (checked: boolean) => rich({ type: 'taskList', content: [
        { type: 'taskItem', attrs: { checked }, content: [p()] },
    ] })
    for (const family of ['text', 'geo', 'note', 'arrow'] as const) {
        const key = (richText: TLRichText) => projectionRevision(family, Mat.Translate(1, 2), { richText })
        expect(key(dir('auto'))).toBe(key(plain))
        expect(key(dir(null))).toBe(key(plain))
        expect(new Set([key(plain), key(dir('ltr')), key(dir('rtl'))]).size).toBe(3)
        expect(key(tasks(true))).not.toBe(key(tasks(false)))
    }
    expect(canonicalRichText(dir('rtl'))).toEqual(rich({ ...paragraph, attrs: { dir: 'rtl' } }))
})

test('TipTap loading and serializing real defaults preserves revisions for text, lists and links', () => {
    const schema = getSchema(richTextConfig.extensions)
    const key = (richText: unknown) => projectionRevision('geo', Mat.Translate(0, 0), { richText })
    const para = p('Item')
    for (const input of [
        toRichText('one\n\ntwo'), rich({ ...para, type: 'heading' }),
        rich(p('One', ['italic', 'bold'])), rich(p('One', ['underline', 'bold', 'italic'])), rich({ type: 'paragraph', content: [
            { type: 'text', text: 'Link', marks: [{ type: 'link', attrs: { href: 'https://example.org' } }] },
        ] }),
        ...['orderedList', 'bulletList', 'taskList'].map(type => rich({ type, content: [
            { type: type === 'taskList' ? 'taskItem' : 'listItem', content: [para, p()] },
        ] })),
    ]) expect(key(schema.nodeFromJSON(input).toJSON())).toBe(key(input))
    expect(key(rich(p('One', ['bold'])))).not.toBe(key(rich(p('One', ['italic']))))
    const link = (href: string) => rich({ type: 'paragraph', content: [
        { type: 'text', text: 'Link', marks: [{ type: 'italic' }, { type: 'link', attrs: { href } }] },
    ] })
    expect(key(link('/a'))).not.toBe(key(link('/b')))
    expect(key(rich({ ...para, attrs: { deviceIndent: 0 } }))).not.toBe(key(rich(para)))
    const ordered = (attrs: object) => rich({ type: 'orderedList', attrs, content: [{ type: 'listItem', content: [para] }] })
    expect(key(ordered({ start: 12, type: 'i' }))).toBe(key(ordered({ type: 'i', start: 12 })))
    expect(key(ordered({ start: 12 }))).not.toBe(key(ordered({ start: 1 })))
})

test('visible whitespace, actual list items and blank arrow masks require a label font', () => {
    const list = (kind: string) => ({ type: kind, content: [
        { type: kind === 'taskList' ? 'taskItem' : 'listItem', content: [p()] },
    ] })
    const nested = rich(list('taskList'), list('orderedList'), list('bulletList'), p('🦉'), p())
    expect(textFromNode(nested)).toBe('\n\n\n🦉\n')
    for (const type of ['text', 'note', 'geo', 'arrow']) {
        const keys = (richText: TLRichText) => [...projectionKeys({ type, props: { font: 'mono', richText } } as TLShape)]
        for (const kind of ['taskList', 'orderedList', 'bulletList']) expect(keys(rich(list(kind)))).toEqual(['mono'])
        for (const mark of ['strike', 'underline', 'highlight', 'link']) expect(keys(rich(p('   ', [mark])))).toEqual(['mono'])
        expect(keys(rich(p('  '), p()))).toEqual(type === 'arrow' ? ['mono'] : [])
        expect(keys(rich(p('   ', ['italic', 'bold'])))).toEqual(type === 'arrow' ? ['mono', 'mono:bold-italic'] : [])
        expect(keys(rich(p()))).toEqual([])
        expect(keys(rich())).toEqual([])
    }
})

test('all six heading levels preload the bold and slanted faces including inline code', () => {
    for (const family of ['draw', 'serif', 'sans', 'mono'] as const) for (let level = 1; level <= 6; level++) {
        const heading = { type: 'heading', attrs: { level }, content: [
            ...p('A').content, ...p('B', ['italic']).content,
            ...p('C', ['code']).content, ...p('D', ['code', 'italic']).content,
        ] }
        expect(richProjection(rich(heading), family).fonts).toEqual(new Set<ProjectionFontKey>([
            family, `${family}:bold`, `${family}:bold-italic`, 'mono:bold', 'mono:bold-italic',
        ]))
    }
})
