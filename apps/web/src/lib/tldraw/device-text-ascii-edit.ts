import type { JSONContent } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import { type EditorState, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { RM_SCALE } from '@weft/rm-ink'
import type { TLRichText } from 'tldraw'
import { prepareEditorSvgLines } from './device-text-svg'
import { nativeFontProfile } from './native-font-profile'

const blockTypes = new Set(['doc', 'paragraph', 'heading', 'bulletList', 'orderedList', 'listItem'])

// Canonically composed kana qualify for the same simple layout as their
// decomposed input. The document and the visible SVG retain the input text.
const simpleCharacters = /^[ -~\u3041-\u3096\u309d-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff]*$/u

/** Project simple left-to-right text from the saved painter. */
export function canProjectSimpleEditor(doc: TLRichText): boolean {
    if (!nativeFontProfile?.notesRaster) return false
    let total = 0
    function plain(node: JSONContent): boolean {
        if (node.type === 'text') {
            const text = node.text ?? ''
            total += text.length
            return total <= 1000 && (simpleCharacters.test(text) ||
                (/[\u3099\u309a]/u.test(text) && simpleCharacters.test(text.normalize('NFC'))))
        }
        return !!node.type && blockTypes.has(node.type) && (node.content?.every(plain) ?? true)
    }
    return plain(doc as JSONContent)
}

interface CaretLine {
    from: number
    to: number
    top: number
    bottom: number
    baseline: number
    em: number
    xs: readonly number[]
}

export interface AsciiEditorProjection {
    lines: CaretLine[]
}

export function projectAsciiEditor(doc: Node, width: number, generation: number): AsciiEditorProjection | undefined {
    const rich: TLRichText = doc.toJSON()
    if (!canProjectSimpleEditor(rich)) return
    const paragraphs: { start: number; length: number }[] = []
    doc.descendants((node, pos) => {
        if (!node.isTextblock) return
        paragraphs.push({ start: pos + 1, length: node.content.size })
        return false
    })
    const shaped = prepareEditorSvgLines(rich, width, generation)
    const lines: CaretLine[] = []
    for (const line of shaped) {
        const source = line.source
        if (!source) return
        const paragraph = paragraphs[source.paragraph]
        if (!paragraph || source.to > paragraph.length) return
        const right = Math.max(line.endX, width - 4)
        const xs = [
            ...line.runs.flatMap(run => run.xs.length === 1 && run.text.length > 1
                ? Array<number>(run.text.length).fill(run.xs[0]!)
                : run.xs),
            source.penEnd,
        ]
        if (xs.length !== source.to - source.from + 1) return
        lines.push({
            from: paragraph.start + source.from,
            to: paragraph.start + source.to,
            top: line.top + 4,
            bottom: line.bottom + 4,
            baseline: line.y,
            em: line.emInk,
            xs: xs.map(x => Math.min(x, right)),
        })
    }
    if (!lines.length || paragraphs.length !== shaped.at(-1)!.source!.paragraph + 1) return
    return { lines }
}

// The end of a soft-wrapped row and the start of the next share one
// document position. Keep the visual side on the immutable selection so
// typing still inserts at that position. A new selection resets the bias.
const upstream = new WeakSet<EditorState['selection']>()

export function caretLine(lines: readonly CaretLine[], selection: EditorState['selection']) {
    const contains = (line: CaretLine) => line.from <= selection.head && selection.head <= line.to
    return upstream.has(selection) ? lines.find(contains) : lines.findLast(contains)
}

function nearestSelection(state: EditorState, line: CaretLine, x: number, extend = false) {
    let hit = 0
    for (let i = 1; i < line.xs.length; i++) {
        if (Math.abs(line.xs[i]! - x) < Math.abs(line.xs[hit]! - x)) hit = i
    }
    const pos = line.from + hit
    const selection = TextSelection.create(state.doc, extend ? state.selection.anchor : pos, pos)
    if (pos === line.to) upstream.add(selection)
    return selection
}

export function asciiEditDecorations(state: EditorState, projection: AsciiEditorProjection): DecorationSet {
    const { selection } = state
    const pieces: { x: number; y: number; width: number; height: number }[] = []
    const caret = selection.empty && caretLine(projection.lines, selection)
    if (caret) {
        const x = caret.xs[selection.head - caret.from]!
        pieces.push({ x, y: caret.top, width: 1, height: caret.em })
    } else {
        for (const line of projection.lines) {
            const from = Math.max(selection.from, line.from)
            const to = Math.min(selection.to, line.to)
            if (from >= to) continue
            const left = line.xs[from - line.from]!
            const right = line.xs[to - line.from]!
            pieces.push({ x: left, y: line.top, width: right - left, height: line.em })
        }
    }
    const widget = Decoration.widget(selection.head, view => {
        const document = view.dom.ownerDocument
        const layer = document.createElement('span')
        layer.dataset.weftAsciiOverlay = selection.empty ? 'caret' : 'selection'
        layer.setAttribute('aria-hidden', 'true')
        for (const piece of pieces) {
            const box = document.createElement('span')
            box.style.left = `${piece.x * RM_SCALE}px`
            box.style.top = `${piece.y * RM_SCALE}px`
            box.style.width = `${piece.width * RM_SCALE}px`
            box.style.height = `${piece.height * RM_SCALE}px`
            layer.append(box)
        }
        return layer
    }, {
        side: -1,
        ignoreSelection: true,
        key: `ascii-edit-${selection.head}-${JSON.stringify(pieces)}`,
    })
    return DecorationSet.create(state.doc, [widget])
}

export function asciiEditClick(view: EditorView, projection: AsciiEditorProjection, event: MouseEvent, width: number): boolean {
    if (view.composing || event.shiftKey) return false
    const rect = view.dom.getBoundingClientRect()
    if (!rect.width) return false
    const scale = width / rect.width
    const y = (event.clientY - rect.top) * scale
    const line = projection.lines.findLast(line => line.top <= y) ?? projection.lines[0]!
    const selection = nearestSelection(view.state, line, (event.clientX - rect.left) * scale)
    view.dispatch(view.state.tr.setSelection(selection))
    return true
}

export function asciiEditVerticalMove(view: EditorView, projection: AsciiEditorProjection, event: KeyboardEvent): boolean {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return false
    if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing || view.composing) return false
    const { selection } = view.state
    if (!selection.empty && !event.shiftKey) return false
    const line = caretLine(projection.lines, selection)
    if (!line) return false
    const index = projection.lines.indexOf(line)
    const next = projection.lines[index + (event.key === 'ArrowUp' ? -1 : 1)]
    if (!next) return false
    const x = line.xs[selection.head - line.from]!
    const target = nearestSelection(view.state, next, x, event.shiftKey)
    view.dispatch(view.state.tr.setSelection(target).scrollIntoView())
    return true
}
