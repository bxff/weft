import { asciiEditClick, asciiEditDecorations, asciiEditVerticalMove, projectAsciiEditor } from './device-text-ascii-edit'
import type { Node } from '@tiptap/pm/model'
import { Plugin, TextSelection } from '@tiptap/pm/state'
import { DecorationSet, type EditorView } from '@tiptap/pm/view'

export function liveInkLayout(element: unknown): Plugin<DecorationSet> {
    const column = element instanceof HTMLElement ? element.closest<HTMLElement>('[data-weft-column-width-ink]') : null
    const width = Number(column?.dataset.weftColumnWidthInk)
    const projected = new WeakMap<Node, { generation: number; layout: ReturnType<typeof projectAsciiEditor> }>()
    function projectedAscii(doc: Node) {
        if (!Number.isFinite(width) || width <= 0) return
        const generation = Number(column?.dataset.weftLayoutGeneration ?? 0)
        const cached = projected.get(doc)
        if (cached?.generation === generation) return cached.layout
        const layout = projectAsciiEditor(doc, width, generation)
        projected.set(doc, { generation, layout })
        return layout
    }
    let preedit: { from: number; text: string } | undefined
    let marks: SVGGElement | null = null

    function updatePreedit(view: EditorView) {
        if (!preedit) return
        const projection = projectedAscii(view.state.doc)
        view.dom.toggleAttribute('data-weft-ime-paint', !!projection)
        if (!marks) {
            // React supplies the group in the shared painter's ink coordinate
            // system. Only the composition plugin owns the group's children.
            marks = view.dom.closest('[data-shape-type="device-text"]')
                ?.querySelector<SVGGElement>('[data-weft-preedit-marks]') ?? null
        }
        const group = marks
        if (!group) return
        group.replaceChildren()
        if (!projection) return
        const from = preedit.from
        const to = from + preedit.text.length
        const { doc, selection } = view.state
        if (to > doc.content.size || doc.textBetween(from, to) !== preedit.text) return

        const addLine = (x1: number, y1: number, x2: number, y2: number, caret = false) => {
            const line = group.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'line')
            line.setAttribute('x1', String(x1))
            line.setAttribute('y1', String(y1))
            line.setAttribute('x2', String(x2))
            line.setAttribute('y2', String(y2))
            line.setAttribute('stroke', '#000')
            line.setAttribute('stroke-width', '1')
            if (caret) line.setAttribute('data-weft-ime-caret', '')
            group.append(line)
        }

        for (const line of projection.lines) {
            const left = Math.max(line.from, from)
            const right = Math.min(line.to, to)
            if (left < right) {
                const y = line.baseline + 2
                addLine(line.xs[left - line.from]!, y, line.xs[right - line.from]!, y)
            }
        }
        const caret = projection.lines.findLast(line => line.from <= selection.head && selection.head <= line.to)
        if (caret) {
            const x = caret.xs[selection.head - caret.from]!
            addLine(x, caret.baseline - caret.em * 0.8, x, caret.baseline + 3, true)
        }
    }

    function clearPreedit(view: EditorView) {
        delete view.dom.dataset.weftImePaint
        marks?.replaceChildren()
        marks = null
        preedit = undefined
    }

    const plugin: Plugin<DecorationSet> = new Plugin({
        view: view => ({ update: updatePreedit, destroy: () => clearPreedit(view) }),
        state: {
            init: (_, state) => {
                const projection = projectedAscii(state.doc)
                return projection ? asciiEditDecorations(state, projection) : DecorationSet.empty
            },
            apply(transaction, previous, _, state) {
                if (!transaction.docChanged && !transaction.selectionSet) return previous
                const projection = projectedAscii(state.doc)
                return projection ? asciiEditDecorations(state, projection) : DecorationSet.empty
            },
        },
        props: {
            handleKeyDown(view, event) {
                const projection = projectedAscii(view.state.doc)
                return projection ? asciiEditVerticalMove(view, projection, event) : false
            },
            handleClick(view, _, event) {
                const projection = projectedAscii(view.state.doc)
                return projection ? asciiEditClick(view, projection, event, width) : false
            },
            handleDOMEvents: {
                compositionstart: (view) => {
                    view.dom.dataset.weftNativeComposition = ''
                    const { selection } = view.state
                    if (selection instanceof TextSelection && selection.$from.sameParent(selection.$to) &&
                        projectedAscii(view.state.doc)) {
                        preedit = { from: selection.from, text: '' }
                        updatePreedit(view)
                    }
                    return false
                },
                compositionupdate: (_, event) => {
                    if (preedit) preedit.text = event.data
                    return false
                },
                compositionend: (view) => {
                    clearPreedit(view)
                    delete view.dom.dataset.weftNativeComposition
                    return false
                },
            },
            attributes(state): Record<string, string> {
                return plugin.getState(state) === DecorationSet.empty ? {} :
                    { 'data-weft-ink-layout': '', 'data-weft-ascii-paint': '' }
            },
            decorations: state => plugin.getState(state),
        },
    })
    return plugin
}
