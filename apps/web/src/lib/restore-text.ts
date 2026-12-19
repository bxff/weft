import type { TextItem } from '@weft/rm-format'
import type { Notebook } from '../../../../device/revisions/client'

type Text = readonly Pick<TextItem, 'deletedLength' | 'value'>[] | undefined
type Book = Pick<Notebook, 'editorTip' | 'editorUpdate' | 'sameVersion' | 'pending'>

// The native reader can report the same error for missing edits and an
// exhausted page. Only explain the limit when the two pages prove it.
export async function reachesRestoreLimit(cause: unknown, book: Book, parent: string, revision: string,
    current: Text, preview: Text) {
    if (cause !== 'Page needs an earlier edit or an updated reader' ||
        !current?.length || !preview || current.some(item => !item.deletedLength)) return false
    // Deleted IDs cannot be reused. With no surviving text, every visible
    // UTF-16 unit in the preview needs a new position. Ignore formatting.
    const erased = current.reduce((n, item) => n + item.deletedLength, 0)
    const added = preview.reduce((n, item) =>
        !item.deletedLength && typeof item.value === 'string' ? n + item.value.length : n, 0)
    // Same expanded position budget as sync-engine's textFits.
    if (!added || erased + added < 131_072) return false
    try {
        // A local save can already be queued when publication fails.
        return !(await book.pending()).length && book.editorTip() === revision &&
            !book.editorUpdate() && book.sameVersion(parent, revision)
    } catch { return false }
}
