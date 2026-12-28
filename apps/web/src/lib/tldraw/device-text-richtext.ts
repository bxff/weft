/**
 * Device root text <-> tldraw rich text (TipTap JSON), using tldraw's own
 * rich text machinery, restricted to what the device can express:
 *   legacy HEADING(2) or size 1 <-> heading level 1 (XL serif)
 *   size 3                     <-> heading level 2 (large serif)
 *   legacy BOLD(3) or size 2    <-> heading level 3 (medium bold sans)
 *   BULLET(4)                  <-> bulletList > listItem
 *   BULLET2(5)                 <-> a bulletList NESTED in the previous item
 *   CHECKBOX(6/7)              <-> taskItem, unchecked / checked
 *   CHECKBOX2(8/9)             <-> an indented taskItem
 *   NUMBERED(10)               <-> orderedList > listItem
 *   NUMBERED2(11)              <-> an orderedList NESTED (device: "a.")
 *   everything else            <-> paragraph
 * Inline bold/italic spans <-> marks.
 *
 * Sizes are the device's style-entry property 2: 0 body, 1 XL serif
 * (metrically = legacy HEADING), 2 medium bold sans, 3 large serif. The size
 * property suppresses list rendering on the device, so headings never come
 * from list styles.
 *
 * deviceStyle retains the imported code even when an explicit size or
 * list property overrides it. Use the current node and task state for edits.
 */

import type { TextParagraph } from '@weft/rm-format'
import { encodeStyleExtra } from '@weft/rm-format'
import type { TLRichText } from 'tldraw'
import { nativeList } from './native-list'

type Mark = { type: string }
type TextNode = { type: 'text'; text: string; marks?: Mark[] }
type Node = {
    type: string
    attrs?: Record<string, unknown>
    content?: (Node | TextNode)[]
}

export type NodeKind =
    | 'paragraph'
    | 'heading1'
    | 'heading2'
    | 'heading3'
    | 'bullet'
    | 'bullet2'
    | 'task'
    | 'task2'
    | 'checked'
    | 'checked2'
    | 'ordered'
    | 'ordered2'

/** The packed list property is unsigned. Depth offsets are checked separately. */
export function parseDeviceIndent(value: unknown): number | undefined {
    if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) {
        return undefined
    }
    const n = Number(value)
    return Number.isInteger(n) && n >= 0 && n <= 0xffffffff ? n : undefined
}

export function nodeKindForParagraph(p: {
    style: number
    sizeCode?: number
    indentLevel?: number
}): NodeKind {
    // size property wins: the device suppresses list rendering under it
    if (p.sizeCode === 1) return 'heading1'
    if (p.sizeCode === 3) return 'heading2'
    if (p.sizeCode === 2) return 'heading3'
    const list = nativeList(p.style, p.indentLevel)
    if (list) return listKind(list.type, list.depth, list.checked)
    return p.style === 2 ? 'heading1' : p.style === 3 ? 'heading3' : 'paragraph'
}

export function listDepthForParagraph(p: TextParagraph, kind = nodeKindForParagraph(p)): number | undefined {
    if (listForKind(kind)) return nativeList(p.style, p.indentLevel)?.depth
}

/** Back-compat shim for callers that only have a style code. */
export function nodeKindForStyle(style: number): NodeKind {
    return nodeKindForParagraph({ style })
}

export interface StyleWrite {
    value: number
    extra?: Uint8Array
}

/** The style a node kind writes back. Callers must SKIP the write when the
 *  paragraph's effective style is unchanged so noncanonical styles and
 *  device-authored size/indent extras survive untouched edits. */
export function styleForNodeKind(kind: NodeKind, oldStyle: number | null): StyleWrite {
    if (kind === 'heading1') return { value: 2 } // legacy heading = XL serif
    if (kind === 'heading2') {
        const extra = encodeStyleExtra({ size: 3 })
        return { value: 1, ...(extra ? { extra } : {}) }
    }
    if (kind === 'heading3') {
        if (oldStyle === 3) return { value: 3 }
        const extra = encodeStyleExtra({ size: 2 })
        return { value: 1, ...(extra ? { extra } : {}) }
    }
    if (kind === 'bullet') return { value: 4 }
    if (kind === 'bullet2') return { value: 5 }
    if (kind === 'task') return { value: 6 }
    if (kind === 'checked') return { value: 7 }
    if (kind === 'task2') return { value: 8 }
    if (kind === 'checked2') return { value: 9 }
    if (kind === 'ordered') return { value: 10 }
    if (kind === 'ordered2') return { value: 11 }
    // Unwrapping a paragraph must not revive a previous marker or heading.
    return { value: 1 }
}

function spanNodes(p: TextParagraph): TextNode[] {
    const out: TextNode[] = []
    for (const s of p.spans) {
        if (!s.text) continue
        const marks: Mark[] = []
        if (s.bold) marks.push({ type: 'bold' })
        if (s.italic) marks.push({ type: 'italic' })
        out.push({ type: 'text', text: s.text, ...(marks.length ? { marks } : {}) })
    }
    return out
}

function paragraphNode(p: TextParagraph): Node {
    const inner = spanNodes(p)
    const indent = p.indentLevel
    return {
        type: 'paragraph',
        attrs: {
            deviceStyle: p.style,
            ...(indent !== undefined ? { deviceIndent: indent } : {}),
        },
        ...(inner.length ? { content: inner } : {}),
    }
}

const headingLevel = { heading1: 1, heading2: 2, heading3: 3 } as const

export type DeviceList = 'taskList' | 'orderedList' | 'bulletList'

export function listKind(type: DeviceList, depth: number, checked = false): NodeKind {
    if (type === 'orderedList') return depth ? 'ordered2' : 'ordered'
    if (type === 'bulletList') return depth ? 'bullet2' : 'bullet'
    return checked ? depth ? 'checked2' : 'checked' : depth ? 'task2' : 'task'
}

export function listForKind(kind: NodeKind): DeviceList | undefined {
    if (kind === 'task' || kind === 'task2' || kind === 'checked' || kind === 'checked2') return 'taskList'
    if (kind === 'ordered' || kind === 'ordered2') return 'orderedList'
    if (kind === 'bullet' || kind === 'bullet2') return 'bulletList'
}

// The stock writer converts size 1/2 to style 2/3 but leaves a hidden
// list property behind. On the next read even an explicit zero wins.
export function unstableHeading(p: Pick<TextParagraph, 'sizeCode' | 'indentLevel'>) {
    return (p.sizeCode === 1 || p.sizeCode === 2) && p.indentLevel !== undefined
}

export function paragraphsToRichText(paragraphs: TextParagraph[], options?: { keepHeadings: true }): TLRichText {
    return deviceBlocksToRichText(paragraphs.map(p => {
        const kind = nodeKindForParagraph(p)
        const block = paragraphNode(p)
        if (kind === 'heading1' || kind === 'heading2' || kind === 'heading3') {
            block.type = 'heading'
            // A deliberate repair must create an SDK history edge even when
            // the rendered heading and its legacy style number stay the same.
            block.attrs = options?.keepHeadings && unstableHeading(p)
                ? { level: headingLevel[kind] }
                : { level: headingLevel[kind], deviceStyle: p.style }
        }
        return { kind, depth: listDepthForParagraph(p, kind), block }
    }))
}

export function deviceBlocksToRichText(rows: { kind: NodeKind; depth: number | undefined; block: Node }[]): TLRichText {
    const content: Node[] = []
    const parents: { depth: number; item: Node }[] = []
    for (const { kind, depth, block } of rows) {
        const type = listForKind(kind)
        if (type && depth !== undefined) {
            const task = type === 'taskList'
            // Lists can change family at any depth. Only extend the last
            // compatible run, otherwise alternating child types reorder.
            while (parents.length && parents.at(-1)!.depth >= depth) parents.pop()
            const siblings = (parents.at(-1)?.item.content ?? content) as Node[]
            let target = siblings.at(-1)
            if (target?.type !== type) {
                target = { type, content: [] }
                siblings.push(target)
            }
            const offset = depth - parents.length
            const item: Node = {
                type: task ? 'taskItem' : 'listItem',
                ...((offset || task) && { attrs: {
                    ...(offset && { deviceListDepthOffset: offset }),
                    ...(task && { checked: kind === 'checked' || kind === 'checked2' }),
                } }),
                content: [block],
            }
            target.content!.push(item)
            parents.push({ depth, item })
            continue
        }
        parents.length = 0
        content.push(block)
    }
    if (content.length === 0) content.push({ type: 'paragraph', attrs: { deviceStyle: 1 } })
    return { type: 'doc', content } as unknown as TLRichText
}

/** Toggle exactly one saved task in document order. The projected
 * column has one task item per native paragraph, including blank rows. */
export function toggleDeviceTask(richText: TLRichText, index: number) {
    const next = structuredClone(richText)
    const visit = (node: Node): boolean => {
        if (node.type === 'taskItem' && index-- === 0) {
            node.attrs = { ...node.attrs, checked: !node.attrs?.checked }
            return true
        }
        return (node.content as Node[] | undefined)?.some(visit) ?? false
    }
    return visit(next as Node) ? next : undefined
}

export interface RichSegment {
    text: string
    bold: boolean
    italic: boolean
}

export interface RichLine {
    text: string
    kind: NodeKind
    /** per-run marks, concatenation equals `text`. */
    segments: RichSegment[]
    /** the rm style this line's node was created from (data-device-style). */
    deviceStyle: number | null
    /** Raw native list property (style extra 3), if present. */
    indentLevel?: number
    listDepth?: number
}

function segmentsOf(node: Node): RichSegment[] {
    const out: RichSegment[] = []
    const walk = (n: Node | TextNode) => {
        if (n.type === 'text') {
            const t = n as TextNode
            const bold = !!t.marks?.some((m) => m.type === 'bold')
            const italic = !!t.marks?.some((m) => m.type === 'italic')
            const last = out[out.length - 1]
            if (last && last.bold === bold && last.italic === italic) last.text += t.text
            else out.push({ text: t.text, bold, italic })
            return
        }
        for (const c of (n as Node).content ?? []) walk(c)
    }
    for (const c of node.content ?? []) if (!isList(c.type)) walk(c)
    return out
}

function deviceStyleOf(node: Node): number | null {
    const v = node.attrs?.deviceStyle
    if (typeof v === 'number') return v
    if (typeof v === 'string' && v !== '') return Number(v)
    return null
}

function isList(type: string): type is DeviceList {
    return type === 'bulletList' || type === 'orderedList' || type === 'taskList'
}

/** Flatten a TipTap doc back to one line per rm paragraph. */
export function richTextToLines(rt: TLRichText): RichLine[] {
    const doc = rt as unknown as Node
    const lines: RichLine[] = []
    const pushBlock = (node: Node, kind: NodeKind, listDepth?: number) => {
        const segments = segmentsOf(node)
        const ind = parseDeviceIndent(node.attrs?.deviceIndent)
        lines.push({
            text: segments.map((s) => s.text).join(''),
            kind,
            segments,
            deviceStyle: deviceStyleOf(node),
            ...(ind !== undefined ? { indentLevel: ind } : {}),
            ...(listDepth !== undefined ? { listDepth } : {}),
        })
    }
    const walkList = (list: Node, depth: number, inheritedOffset: number) => {
        if (!isList(list.type)) return
        for (const item of (list.content ?? []) as Node[]) {
            if (item.type !== 'listItem' && item.type !== 'taskItem') continue
            const offset = Math.max(inheritedOffset, parseDeviceIndent(item.attrs?.deviceListDepthOffset) ?? 0)
            const level = depth + offset
            const kind = listKind(list.type, level, item.attrs?.checked === true)
            // TipTap permits several paragraphs in one item. Each needs a
            // native opener, including empty rows and checked continuations.
            if (!item.content?.length) pushBlock({ type: 'paragraph' }, kind, level)
            for (const child of (item.content ?? []) as Node[]) {
                if (isList(child.type)) walkList(child, depth + 1, offset)
                else pushBlock(child, kind, level)
            }
        }
    }
    for (const node of (doc.content ?? []) as Node[]) {
        if (isList(node.type)) walkList(node, 0, 0)
        else if (node.type === 'heading') {
            const level = node.attrs?.level
            pushBlock(node, level === 2 ? 'heading2' : level === 3 ? 'heading3' : 'heading1')
        } else pushBlock(node, 'paragraph')
    }
    return lines
}
