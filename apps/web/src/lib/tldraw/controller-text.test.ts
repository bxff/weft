/**
 * textFromNode: TipTap doc -> the plain text the projection renders.
 * Paragraphs join by '\n' (no trailing newline on the last block), and empty
 * paragraphs (TipTap omits `content`) survive as blank lines.
 */

import { expect, test } from 'bun:test'
import { StudioController } from './controller'
import { textFromNode } from './richtext-plain'

const p = (text?: string) => ({
    type: 'paragraph',
    ...(text ? { content: [{ type: 'text', text }] } : {}),
})
const doc = (...content: object[]) => ({ type: 'doc', content })

test('only a mounted guest editor exposes its unresolved device text for local copying', () => {
    const notebook = { sharedEditor: true, preview: false, current: () => true }
    const controller = Object.assign(Object.create(StudioController.prototype), { opts: { notebook } })
    expect(controller.guestTextDraft).toBeUndefined()
    controller.deviceTextConflict = { text: 'one\ntwo' }
    expect(controller.guestTextDraft).toBe('one\ntwo')
    notebook.preview = true
    expect(controller.guestTextDraft).toBeUndefined()
    notebook.preview = false
    notebook.sharedEditor = false
    expect(controller.guestTextDraft).toBeUndefined()
    notebook.sharedEditor = true
    notebook.current = () => false
    expect(controller.guestTextDraft).toBeUndefined()
    notebook.current = () => true
    controller.disposed = true
    expect(controller.guestTextDraft).toBeUndefined()
})

test('single paragraph has no trailing newline', () => {
    expect(textFromNode(doc(p('tldraw')))).toBe('tldraw')
})

test('paragraphs join with newline separators', () => {
    expect(textFromNode(doc(p('one'), p('two')))).toBe('one\ntwo')
})

test('empty paragraphs survive as blank lines', () => {
    expect(textFromNode(doc(p('a'), p(), p('b')))).toBe('a\n\nb')
    expect(textFromNode(doc(p('a'), p()))).toBe('a\n')
})

test('headings count as blocks', () => {
    expect(
        textFromNode(doc({ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'title' }] }, p('body'))),
    ).toBe('title\nbody')
})

test('list items flatten to their paragraph lines', () => {
    const list = {
        type: 'bulletList',
        content: [
            { type: 'listItem', content: [p('first')] },
            { type: 'listItem', content: [p('second')] },
        ],
    }
    expect(textFromNode(doc(list))).toBe('first\nsecond')
})

test('marked text and hard breaks stay inline', () => {
    const para = {
        type: 'paragraph',
        content: [
            { type: 'text', text: 'bo', marks: [{ type: 'bold' }] },
            { type: 'text', text: 'ld' },
        ],
    }
    expect(textFromNode(doc(para))).toBe('bold')
})

test('projection preserves marked text, hard breaks and astral characters across leaves', () => {
    const leaves = [
        { type: 'text', text: 'A\uD83D', marks: [{ type: 'bold' }] },
        { type: 'text', text: '\uDD8BD', marks: [{ type: 'italic' }] },
        { type: 'hardBreak' },
        { type: 'text', text: 'é' },
    ]
    expect(textFromNode(doc({ type: 'paragraph', content: leaves }))).toBe('A🖋D\né')
})
