import type { Library } from '../../../../device/revisions/client'
import { inspectPdf } from './pdf-render'
import { PDF_INK_PER_PT } from './tldraw/sheet'

const unreadable = 'Choose a complete, unencrypted .rmdoc export of one document.'

export async function importFile(library: Library, file: File, name: string, parent: string, document: string, signal: AbortSignal) {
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
