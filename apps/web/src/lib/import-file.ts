import type { Library } from '../../../../device/revisions/client'
import { inspectPdf } from './pdf-render'
import type { PrintedBook } from './epub'
import { PDF_INK_PER_PT } from '@weft/rm-ink/sheet'

const unreadable = 'Choose a complete, unencrypted .rmdoc export of one document.'

export type ImportItem = { file: File; document: string; parent: string; layout?: PrintedBook }

export async function importFile(library: Library, item: ImportItem, name: string, signal: AbortSignal) {
    const { file, document, parent } = item
    if (/\.epub$/i.test(file.name)) {
        const { paginateEpub } = await import('./epub')
        // Only the current queue item keeps this paper through a retry.
        // Release it with that item after success, dismissal or account change.
        const book = item.layout ??= await paginateEpub(file, signal)
        signal.throwIfAborted()
        await library.importBook(name, parent, document, file, { type: 'epub', ...book })
        return
    }
    const imageSize = async (bytes: Uint8Array) => {
        signal.throwIfAborted()
        const bitmap = await createImageBitmap(new Blob([bytes.slice()]))
        const { width, height } = bitmap
        bitmap.close()
        signal.throwIfAborted()
        if (!width || !height) throw Error('Empty image')
        return { width, height }
    }
    if (/\.jpe?g$|\.png$/i.test(file.name)) {
        await library.importBook(name, parent, document, file, {
            type: 'photo', extension: /\.png$/i.test(file.name) ? 'png' : 'jpg', imageSize,
        })
        return
    }
    const { inArchive } = await import('./book-archive')
    let opened = false
    try {
        await inArchive(file, signal, async archive => {
            opened = true
            await library.importBook(name, parent, document, file, {
                type: 'rmdoc', imageSize, archive: {
                    ...archive,
                    // PDF.js can transfer its input. Keep the original for the encrypted import.
                    pdfSheets: async pdf => (await inspectPdf(async () => pdf.slice(), signal))?.dimensions.map(({ w, h }) =>
                        ({ width: w * PDF_INK_PER_PT, height: h * PDF_INK_PER_PT })),
                },
            })
        })
    } catch (error) {
        signal.throwIfAborted()
        if (!opened) return unreadable
        throw error
    }
}
