import {
    createTLStore, defaultBindingUtils, defaultShapeUtils, defaultTools, Editor, putExcalidrawContent,
    type TLContent,
} from 'tldraw'

// A whole diagram, not a keyword in the middle of prose. A fenced diagram
// is also common when copying from a Markdown editor.
export function mermaidSource(text: string) {
    const trimmed = text.trim()
    const fenced = /^```mermaid[ \t]*\r?\n([\s\S]+)\n```$/i.exec(trimmed)
    const source = (fenced?.[1] ?? trimmed).trim()
    const body = source.replace(/^(?:%%[^\n]*\n\s*)+/, '')
    const supported = /^(?:(?:flowchart|graph)\s+(?:TD|TB|BT|RL|LR)|sequenceDiagram|stateDiagram(?:-v2)?|mindmap)\s*(?:;|\r?\n)/.test(body)
    const other = /^(?:classDiagram|erDiagram|gantt|pie(?:[ \t]+showData)?(?:[ \t]+title[ \t]+[^\n]*)?|gitGraph|journey|timeline|quadrantChart|xychart-beta|flowchart|graph)[ \t]*\r?\n/.test(body)
    if (!supported && !fenced && !other) return
    // Mermaid lays out an offscreen SVG. Keep directives, external
    // resources, HTML labels and callbacks out of that document.
    const unsafe = /%%\s*\{|@\{|<\/?[a-z]|\b(?:click\s+|url\s*\(|https?:|data:|javascript:)|@import/i
    return { source, supported: supported && source.length <= 50_000 && !unsafe.test(source) }
}

type Diagram = { mermaid: string } | { excalidraw: unknown }

/** Both SDK converters write incrementally. Isolate layout and validation
 * from the notebook, then paste the whole result through its usual handler. */
export async function diagramContent(editor: Editor, diagram: Diagram): Promise<TLContent> {
    const container = document.createElement('div')
    container.style.cssText = 'position:absolute;left:-100000px;top:0;visibility:hidden'
    const utils = { shapeUtils: defaultShapeUtils, bindingUtils: defaultBindingUtils }
    const draft = new Editor({
        ...utils, tools: defaultTools, store: createTLStore(utils), getContainer: () => container,
        options: { text: editor.options.text }, initialState: 'select',
    })
    document.body.appendChild(container)
    try {
        if ('mermaid' in diagram) {
            const { createMermaidDiagram } = await import('@tldraw/mermaid')
            await createMermaidDiagram(draft, diagram.mermaid, {
                blueprintRender: { position: { x: 0, y: 0 } },
                mermaidConfig: { securityLevel: 'strict', htmlLabels: false, suppressErrorRendering: true },
            })
            // Mermaid uses background rectangles as parents. Only groups
            // own children in Weft. Keep the rectangle and its children
            // together without changing any of their page transforms.
            for (const shape of draft.getCurrentPageShapes().reverse()) {
                if (shape.type !== 'geo') continue
                const children = draft.getSortedChildIdsForParent(shape.id)
                if (!children.length) continue
                draft.reparentShapes(children, shape.parentId)
                draft.groupShapes([shape.id, ...children])
            }
        } else {
            await excalidrawShapes(draft, diagram.excalidraw)
        }
        const content = draft.getContentFromCurrentPage(draft.getSortedChildIdsForParent(draft.getCurrentPageId()))
        if (!content?.shapes.length || content.shapes.length !== draft.getCurrentPageShapeIds().size) {
            throw Error('Incomplete diagram')
        }
        return content
    } finally {
        draft.dispose()
        container.remove()
    }
}

// The SDK silently skips unsupported Excalidraw elements and merges
// container labels into their parent. Check that every mark made it across.
async function excalidrawShapes(draft: Editor, input: unknown) {
    if (!input || typeof input !== 'object' || !('elements' in input) || !Array.isArray(input.elements) ||
        !input.elements.length || input.elements.length > draft.options.maxShapesPerPage) throw Error('Invalid selection')
    const labels = new Set<string>()
    const ids = new Set<string>()
    for (const element of input.elements) {
        if (!['rectangle', 'ellipse', 'diamond', 'arrow', 'text', 'line', 'freedraw'].includes(element.type) ||
            element.isDeleted || typeof element.id !== 'string' || ids.has(element.id) || element.groupIds?.length > 1 ||
            ![element.x, element.y, element.width, element.height, element.angle].every(Number.isFinite)) {
            throw Error('Unsupported Excalidraw element')
        }
        ids.add(element.id)
        for (const bound of element.boundElements ?? []) if (bound.type === 'text') labels.add(bound.id)
    }
    await putExcalidrawContent(draft, input)
    const marks = draft.getCurrentPageShapes().filter(s => s.type !== 'group')
    if (marks.length !== ids.size - labels.size) throw Error('Incomplete Excalidraw selection')
    // The converter leaves the draw util's default unfinished flag set.
    draft.updateShapes(marks.flatMap(s => s.type === 'draw' ? [
        { id: s.id, type: s.type, props: { isComplete: true } },
    ] : []))
}
