import { RmDocument, bytesToUuidLE, linearizeRootText, type TextParagraph } from '@weft/rm-format'
import { BookImportError, importBook, inspectInk } from '../../../../../device/revisions/import-book'
import { sheetLayout } from '../../../../../device/revisions/duplicate'
import { document_pages } from '../../../../../device/target/revisions/weft_revisions.js'
import { inArchive } from '../book-archive'
import { imageSize } from '../image-size'
import { CanvasPasteError } from './canvas-paste'
import type { JSONContent } from '@tiptap/core'
import type { TLRichText } from 'tldraw'
import { paragraphsToRichText } from './device-text-richtext'
import { nativeList, nativeListMarker } from './native-list'
import { nativeBulletGlyph } from './text-metrics'

export type PageOption = {
    strokes: number
    photos: number
    text: boolean
    textNotice?: string
    layers: number
    hidden: boolean
    anchored: boolean
    unavailable?: string
    nested?: boolean
    template?: string
}

type PageSource = {
    ink: Uint8Array
    template?: string
    photo?: (name: string) => { bytes: Uint8Array; width: number; height: number } | undefined
}

// The picker and the actual paste must agree even for an empty list item.
// Property 2 wins over the packed property 3, which wins over legacy styles.
function* canvasRows(paragraphs: TextParagraph[]) {
    const counters: number[] = []
    let parents = 0
    for (const p of paragraphs) {
        const unsupported = (p.sizeCode ?? 0) > 3 || p.style < 0 || p.style > 11
        const visible = p.spans.some(s => s.text.trim())
        const list = p.sizeCode ? undefined : nativeList(p.style, p.indentLevel)
        const depth = list?.depth ?? 0
        const level = Math.min(parents, depth)
        const number = nativeListMarker(counters, list?.type === 'orderedList' ? '#' : undefined, depth)
        // A task is text on the canvas. An orphan cannot acquire fake
        // parents, and the ordinary text projector skips empty markers.
        let prefix = ''
        if (list && (list.type === 'taskList' || level < depth || !visible)) {
            const label = list.type === 'taskList' ? (list.checked ? '[x]' : '[ ]') : number ?? nativeBulletGlyph(depth)
            prefix = '    '.repeat(depth - level + Number(level > 0)) + label + ' '
        }
        yield { p, unsupported, visible, list, level, prefix, start: counters[depth] }
        parents = level + Number(!!list && !prefix)
    }
}

function describeText(paragraphs: TextParagraph[]) {
    let text = false, tasks = false, literal = false, nested = false
    for (const { unsupported, visible, list, prefix } of canvasRows(paragraphs)) {
        text ||= unsupported || visible || !!list
        if (!list) continue
        if (list.type === 'taskList') tasks = true
        else if (prefix) literal = true
        else if (list.depth) nested = true
    }
    const textNotice = [
        tasks && 'Checkboxes become [ ] or [x] text.',
        literal && 'Some list items use typed markers.',
        nested && 'Nested lists use canvas markers and numbering.',
    ].filter(Boolean).join(' ')
    return { text, ...(textNotice && { textNotice }) }
}

export function canvasParagraphs(paragraphs: TextParagraph[]): TLRichText {
    const content: JSONContent[] = []
    const parents = [content]
    for (const { p, unsupported, list, level, prefix, start } of canvasRows(paragraphs)) {
        if (unsupported) {
            throw new CanvasPasteError('This page uses unsupported text formatting. Open the notebook with Import instead.')
        }
        // Feed only the effective heading and original inline spans to the
        // column converter. Never copy hidden column metadata into labels.
        const legacy = list ? undefined : p.style === 2 ? 1 : p.style === 3 ? 2 : undefined
        const sizeCode = p.sizeCode || legacy
        const spans = prefix ? [{ text: prefix, bold: false, italic: false }, ...p.spans] : p.spans
        const block = paragraphsToRichText([{ startId: p.startId, style: 1, sizeCode, spans }]).content[0] as JSONContent
        delete block.attrs?.deviceStyle
        if (!sizeCode) delete block.attrs
        parents.length = level + 1
        const siblings = parents[level]!
        if (!list || prefix) {
            siblings.push(block)
            continue
        }
        // An intervening bullet or task restarts the stock counter even
        // when it belongs to the preceding child, so split the ordered run.
        let run = siblings.at(-1)
        if (run?.type !== list.type || (start && (run.attrs?.start ?? 1) + run.content!.length !== start)) {
            run = { type: list.type, content: [], ...(start && start > 1 && { attrs: { start } }) }
            siblings.push(run)
        }
        const children = [block]
        run.content!.push({ type: 'listItem', content: children })
        parents.push(children)
    }
    return { type: 'doc', content }
}

export function describePage({ ink, template }: PageSource): PageOption {
    const doc = RmDocument.parse(ink, { readOnly: true })
    const tree = doc.tree()
    let strokes = 0, photos = 0, groups = 0
    let hidden = tree.root.visible?.value === false
    for (const [, item] of tree.walk()) {
        if (item.kind === 'line') strokes++
        else if (item.kind === 'image') {
            // A crop may live in the registry even when the quad covers
            // the entire texture. Copying the whole photo would reveal it.
            const flags = tree.imageRegistry.get(bytesToUuidLE(item.uuid.value))?.flags.value
            if (flags?.length !== 2 || flags[0] !== 17 || flags[1] !== 0)
                throw new CanvasPasteError('This page has a cropped or unsupported photo. Remove it from a copy of the page before pasting.')
            photos++
        } else if (item.kind === 'group') {
            groups++
            hidden ||= item.visible?.value === false
        } else throw new CanvasPasteError('This page contains marks Weft can’t paste. Open it with Import instead.')
    }
    const text = describeText(tree.rootText ? linearizeRootText(tree.rootText) : [])
    const layers = doc.layers().length
    return { strokes, photos, ...text, hidden, layers, ...groups > layers && { nested: true },
        anchored: doc.anchoredGroups().length > 0, ...template && template !== 'Blank' && { template } }
}

/** Use the library reader for validation, page order and assets only.
 * No document, directory, remote key or history entry is created here. */
export async function readNativePages(file: File, signal: AbortSignal): Promise<PageSource[]> {
    signal.throwIfAborted()
    const loose = /\.rm$/i.test(file.name)
    try {
        if (loose) {
            if (file.size > 32 << 20) throw new CanvasPasteError('Choose an .rm page up to 32 MiB.')
            const bytes = new Uint8Array(await file.arrayBuffer())
            signal.throwIfAborted()
            return [{ ink: inspectInk(bytes, 'loose') }]
        }
        if (file.size > 128 << 20) throw new CanvasPasteError('Choose an .rmdoc notebook up to 128 MiB.')
        const sizes = new Map<Uint8Array, { width: number; height: number }>()
        const { files } = await inArchive(file, signal, archive =>
            importBook(file, 'Clipboard', '', crypto.randomUUID(), {
                type: 'rmdoc', imageSize: async bytes => {
                    const size = await imageSize(bytes, signal)
                    sizes.set(bytes, size)
                    return size
                },
                archive: { ...archive, pdfSheets: async () => {
                    throw new BookImportError('Use Import in the library to keep PDF and EPUB page backgrounds.')
                } },
            }, signal))
        const content = files.get('content') as Uint8Array
        const { pages } = sheetLayout(JSON.parse(new TextDecoder().decode(content)), document_pages(content),
            files.get('pagedata') as Uint8Array | undefined, false)
        if (!pages.length) throw new CanvasPasteError('This notebook has no pages to paste.')
        return pages.map(({ id, template }) => ({
            template, ink: files.get(id + '/ink') as Uint8Array,
            photo: name => {
                const bytes = files.get(id + '/' + name)
                if (!(bytes instanceof Uint8Array)) return
                const size = sizes.get(bytes)
                return size && { bytes, ...size }
            },
        }))
    } catch (error) {
        signal.throwIfAborted()
        if (error instanceof CanvasPasteError) throw error
        if (error instanceof BookImportError) throw new CanvasPasteError(error.message)
        throw new CanvasPasteError(loose
            ? 'Choose a readable v6 .rm page. For photos or older pages, paste the complete .rmdoc notebook.'
            : 'Choose a complete, unencrypted .rmdoc notebook.')
    }
}
