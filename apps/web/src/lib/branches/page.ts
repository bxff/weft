import type { Notebook } from '../../../../../device/revisions/client'
import { valid_asset_filename, valid_image } from '../../../../../device/target/revisions/weft_revisions.js'
import type { NotebookPdf } from '../pdf-render'
import type { NotebookPage } from '../tldraw/controller'

type Journal = Awaited<ReturnType<Notebook['editorPage']>>
type Read = (key: string, signal?: AbortSignal) => Promise<Uint8Array | undefined>

/** A frozen preview and a shared viewer both need an immutable journal,
 * regardless of which tools the editor displays. Asset lookups stay local
 * to the chosen sheet and the authenticated selection. */
export async function pageView(page: string, journal: Journal, read: Read, pdf: NotebookPdf,
    signal: AbortSignal, preview: boolean | 'fit', templates?: () => Promise<Uint8Array | undefined>): Promise<NotebookPage> {
    const { source, template } = journal
    const paper = source && source.fileIndex !== null
        ? await pdf.render(source.pdfId!, source.fileIndex, () => read('pdf'), signal) : undefined
    signal.throwIfAborted()
    return {
        preview, paper,
        journal: preview ? { ...journal, commit: async () => { throw Error('Read only') } } : journal,
        current: () => !signal.aborted,
        templates: template && templates ? { current: template, load: templates, pick: () => {}, readOnly: true } : undefined,
        async asset(name, request) {
            const active = request ? AbortSignal.any([request, signal]) : signal
            active.throwIfAborted()
            if (name === 'ink' || name === 'overlay') return read(page + '/' + name, active)
            if (!valid_asset_filename(name)) throw Error('Invalid image name')
            const data = await read(page + '/' + name, active)
            active.throwIfAborted()
            if (!data || !valid_image(name, data)) throw Error('Image unavailable')
            return data
        },
        status() {},
    }
}
