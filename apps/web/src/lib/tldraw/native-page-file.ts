import { RmDocument, bytesToUuidLE, linearizeRootText, type TextParagraph } from '@weft/rm-format'
import { BookImportError, importBook, inspectInk } from '../../../../../device/revisions/import-book'
import { sheetLayout } from '../../../../../device/revisions/duplicate'
import { document_pages } from '../../../../../device/target/revisions/weft_revisions.js'
import { inArchive } from '../book-archive'
import { imageSize } from '../image-size'
import { CanvasPasteError } from './canvas-paste'

export type PageOption = {
    strokes: number
    photos: number
    text: boolean
    layers: number
    hidden: boolean
    anchored: boolean
    nested?: boolean
    template?: string
}

type PageSource = {
    ink: Uint8Array
    template?: string
    photo?: (name: string) => { bytes: Uint8Array; width: number; height: number } | undefined
}

export function canvasParagraphs(paragraphs: TextParagraph[]) {
    // Canvas text has no native task control or paragraph-wide bold style.
    return paragraphs.map(p => {
        if (p.sizeCode && p.sizeCode > 3 || p.style < 0 || p.style > 11 || (p.indentLevel ?? 0) > 32) {
            throw new CanvasPasteError('This page uses unsupported text formatting. Open the notebook with Import instead.')
        }
        if (p.sizeCode) return p
        if (p.style === 3) return { ...p, style: 1, spans: p.spans.map(s => ({ ...s, bold: true })) }
        if (p.style >= 6 && p.style <= 9) {
            const text = (p.style >= 8 ? '    ' : '') + (p.style % 2 ? '[x] ' : '[ ] ')
            return { ...p, style: 1, indentLevel: undefined, spans: [{ text, bold: false, italic: false }, ...p.spans] }
        }
        return p
    })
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
                throw new CanvasPasteError('This page has a cropped or unsupported photo. Open it with Import instead.')
            photos++
        } else if (item.kind === 'group') {
            groups++
            hidden ||= item.visible?.value === false
        } else throw new CanvasPasteError('This page contains marks Weft can’t paste. Open it with Import instead.')
    }
    const text = !!tree.rootText && linearizeRootText(tree.rootText).some(p =>
        p.spans.some(s => s.text.trim()) || p.style >= 4)
    const layers = doc.layers().length
    return { strokes, photos, text, hidden, layers, ...groups > layers && { nested: true },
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
