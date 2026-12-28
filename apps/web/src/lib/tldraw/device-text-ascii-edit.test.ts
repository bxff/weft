import { expect, test } from 'bun:test'
import { Schema } from '@tiptap/pm/model'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import { asciiEditDecorations, canProjectSimpleEditor, projectAsciiEditor } from './device-text-ascii-edit'
import { buildSvgLines } from './device-text-svg'

const schema = new Schema({
    nodes: {
        doc: { content: 'paragraph+' },
        paragraph: { content: 'text*' },
        text: {},
    },
    marks: { bold: {}, italic: {} },
})
function paragraph(text: string) {
    return schema.node('doc', null, schema.node('paragraph', null, schema.text(text)))
}

test('open-column projection stays within the measured character set and length cap', () => {
    for (const text of [' !#$%~', 'a'.repeat(1000)]) expect(canProjectSimpleEditor(paragraph(text).toJSON())).toBeTrue()
    for (const text of ['a'.repeat(1001), '日本語', 'e\u0301', '😀', 'é', 'a\tb', 'a\nb']) {
        expect(canProjectSimpleEditor(paragraph(text).toJSON())).toBeFalse()
        expect(projectAsciiEditor(paragraph(text), 936, 0)).toBeUndefined()
    }
})

test('ProseMirror insert, selection and deletion use the same measured lines as the saved SVG', () => {
    const doc = schema.node('doc', null, schema.node('paragraph', null, [
        schema.text('Ai '), schema.text('Ai', [schema.mark('bold')]),
    ]))
    const state = EditorState.create({ doc })
    const inserted = state.apply(state.tr.insertText('1', 2))
    const selected = inserted.apply(inserted.tr.setSelection(TextSelection.create(inserted.doc, 2, 3)))
    const deleted = selected.apply(selected.tr.deleteSelection())
    for (const [i, step] of [state, inserted, selected, deleted].entries()) {
        const projected = projectAsciiEditor(step.doc, 75, 0)!
        const saved = buildSvgLines(step.doc.toJSON(), 75)
        expect(projected.lines.length).toBe(i === 1 || i === 2 ? 2 : 1)
        expect(asciiEditDecorations(step, projected).find()).toHaveLength(1)
        expect(projected.lines.map(l => [l.from, l.to, l.baseline, ...l.xs])).toEqual(saved.map(line => [
            line.source.from + 1, line.source.to + 1, line.y, ...line.runs.flatMap(run => run.xs), line.source.penEnd,
        ]))
    }
    expect(doc.eq(deleted.doc)).toBeTrue()
})
