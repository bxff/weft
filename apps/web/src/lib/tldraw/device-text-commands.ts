import type { Editor } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import { TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import {
    deviceBlocksToRichText, listForKind, listKind, richTextToLines, type DeviceList,
} from './device-text-richtext'

type Format = DeviceList | 0 | 1 | 2 | 3 | 'indent' | 'outdent'

function blocks(doc: Node) {
    const rows: { node: Node; start: number; end: number }[] = []
    doc.descendants((node, pos) => {
        if (!node.isTextblock) return
        rows.push({ node, start: pos + 1, end: pos + 1 + node.content.size })
        return false
    })
    return rows
}

// The nearest item owns a paragraph. An ordered child of a checked item
// must neither toggle the ancestor nor activate two toolbar buttons.
export function deviceSelection({ doc, selection }: EditorState) {
    const tasks = new Map<number, Node>()
    const families = new Set<string>()
    let hasTaskAncestor = false, inList = false
    doc.nodesBetween(selection.from, selection.to, (node, pos) => {
        if (!node.isTextblock) return
        const at = doc.resolve(pos)
        let depth = -1
        for (let i = at.depth; i > 0; i--) {
            const parent = at.node(i)
            if (parent.type.name !== 'listItem' && parent.type.name !== 'taskItem') continue
            inList = true
            depth++
            if (parent.type.name === 'taskItem') {
                hasTaskAncestor = true
                if (depth === 0) tasks.set(at.before(i), parent)
            }
        }
        families.add(depth < 0 ? '' : at.node(-1).type.name)
        return false
    })
    return { tasks, hasTaskAncestor, inList, active: families.size === 1 ? families.values().next().value : undefined }
}

export function toggleSelectedTasks(view: EditorView) {
    const { tasks, hasTaskAncestor } = deviceSelection(view.state)
    if (tasks.size) {
        const checked = !tasks.values().next().value!.attrs.checked
        const tr = view.state.tr
        const { storedMarks } = tr
        for (const [pos, item] of tasks) tr.setNodeMarkup(pos, undefined, { ...item.attrs, checked })
        if (tr.selection.empty && storedMarks) tr.setStoredMarks(storedMarks)
        view.dispatch(tr)
    }
    // Also intercept the SDK ancestor toggle inside a non-task child.
    return hasTaskAncestor
}

/** TipTap's list commands operate on whole wrappers. A native selection
 * can cross headings and several different list types. Change just those
 * paragraphs, retaining the original inline nodes and both caret offsets.
 * Without a requested format, split multi-paragraph items after a paste. */
export function restructureDeviceRows(tr: Transaction, format?: Format) {
    const { doc, selection, storedMarks } = tr
    const lines = richTextToLines(doc.toJSON())
    const rows = blocks(doc)
    const first = rows.findIndex(r => r.end >= selection.from)
    const last = rows.findLastIndex(r => r.start <= selection.to)
    if (first < 0 || last < first || lines.length !== rows.length) return false
    const selected = lines.slice(first, last + 1)
    const indent = format === 'outdent' || format === 'indent'
    const remove = selected.every(line => typeof format === 'number'
        ? !format || line.kind === 'heading' + format
        : listForKind(line.kind) === format)
    const next = deviceBlocksToRichText(lines.map((line, i) => {
        const block = rows[i]!.node.toJSON()
        let kind = line.kind, depth = line.listDepth
        if (format !== undefined && first <= i && i <= last) {
            const type = indent ? listForKind(kind) : format
            if (!type && indent) return { kind, depth, block }
            if (remove || typeof type === 'number' || !type || (format === 'outdent' && !depth)) {
                const level = !remove && typeof type === 'number' ? type : 0
                depth = undefined
                kind = level === 1 ? 'heading1' : level === 2 ? 'heading2' : level === 3 ? 'heading3' : 'paragraph'
                block.type = level ? 'heading' : 'paragraph'
                block.attrs = { dir: block.attrs?.dir, ...(level && { level }) }
            } else {
                depth = (depth ?? 0) + (format === 'outdent' ? -1 : format === 'indent' ? 1 : 0)
                kind = listKind(type, depth, kind === 'checked' || kind === 'checked2')
                block.type = 'paragraph'
                block.attrs = { dir: block.attrs?.dir }
            }
        } else if (block.type === 'heading' && depth !== undefined) {
            // A heading and a marker cannot coexist on one stock text row.
            // Preserve the heading and break the list around it.
            depth = undefined
            kind = block.attrs.level === 3 ? 'heading3' : block.attrs.level === 2 ? 'heading2' : 'heading1'
        }
        return { kind, depth, block }
    }))
    const replacement = doc.type.schema.nodeFromJSON(next)
    if (replacement.content.eq(doc.content)) return true
    const after = blocks(replacement)
    if (after.length !== rows.length || after.some((row, i) => !row.node.content.eq(rows[i]!.node.content))) return false
    const start = after[first]!.start + Math.max(0, selection.from - rows[first]!.start)
    const end = after[last]!.end - Math.max(0, rows[last]!.end - selection.to)
    tr.replaceWith(0, doc.content.size, replacement.content)
    const reverse = selection.head < selection.anchor
    tr.setSelection(TextSelection.create(tr.doc, reverse ? end : start, reverse ? start : end))
    // Setting a selection clears the caret marks. [] explicitly turns a mark off.
    if (selection.empty && storedMarks) tr.setStoredMarks(storedMarks)
    return true
}

export function formatDeviceRows(editor: Editor, format: Format) {
    return editor.chain().focus().command(({ tr }) => restructureDeviceRows(tr, format)).run()
}
