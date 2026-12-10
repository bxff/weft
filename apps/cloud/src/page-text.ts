import {
    assertNoOpaqueRootText, createRootText, deleteText, diffCodePoints, insertText,
    linearizeRootText, RmDocument, rootTextCharPositions, type CrdtId, type RootTextLineage,
} from '@weft/rm-format'

// All API writes allocate from the current page's clock under the writer lock.
const API_AUTHOR = 'c10d0000-0000-4000-a000-000000000003'
const SYSTEM_AUTHOR = '00000000-0000-0000-0000-000000000000'
export const MAX_TEXT_UNITS = 32_768
export const MAX_NATIVE_POSITIONS = 131_072

export class PageTextError extends Error {
    constructor(readonly status: 404 | 409 | 413 | 422, message: string) { super(message) }
}

export function parseTextPage(bytes: Uint8Array) {
    let doc
    try {
        doc = RmDocument.parse(bytes)
        assertNoOpaqueRootText(doc)
    } catch {
        throw new PageTextError(422, 'Page has unsupported native text')
    }
    const roots = doc.blocks.filter(block => block.type === 'rootText')
    if (roots.length > 1) throw new PageTextError(422, 'Page has multiple native text blocks')
    // A compact tombstone can represent many characters. Bound expansion before
    // the codec allocates one position per character, including deleted ones.
    const size = roots[0]?.textItems.reduce((n, item) =>
        n + Math.max(item.deletedLength, typeof item.value === 'string' ? item.value.length : 1), 0) ?? 0
    if (size > MAX_NATIVE_POSITIONS) throw new PageTextError(413, 'Page exceeds the text editing limit')
    return doc
}

export function pageText(doc: RmDocument): string {
    const root = doc.rootTextBlock
    return root ? linearizeRootText(root.text).map(p => p.spans.map(s => s.text).join('')).join('\n') : ''
}

function characters(doc: RmDocument, text: string, lineage: RootTextLineage | undefined) {
    const authors = doc.authorTable()
    const points = [...text]
    let visible = 0
    const root = doc.rootTextBlock
    const positions = root ? rootTextCharPositions(root.text) : []
    return positions.map(({ id, deleted }) => {
        const actor = id.part1 === 0 ? SYSTEM_AUTHOR : authors.get(id.part1)
        if (!actor) throw new PageTextError(422, 'Unknown native text author')
        const clock = lineage?.[`${actor}:${id.part2}`]?.clock ?? id.part2
        return { key: `${actor}:${clock}`, id, value: deleted ? null : points[visible++] }
    })
}

export function editPageText(base: RmDocument, current: RmDocument, draft: string,
    baseLineage: RootTextLineage | undefined, currentLineage: RootTextLineage | undefined): boolean {
    const original = pageText(base)
    if (original === draft) return false
    const source = characters(base, original, baseLineage).filter(c => c.value !== null)
    const currentChars = characters(current, pageText(current), currentLineage)
    const byKey = new Map(currentChars.map(c => [c.key, c]))
    if (byKey.size !== currentChars.length || new Set(source.map(c => c.key)).size !== source.length) {
        throw new PageTextError(422, 'Ambiguous native text identity')
    }
    const resolve = (index: number) => {
        const old = source[index]!
        const live = byKey.get(old.key)
        if (!live || (live.value !== null && live.value !== old.value)) {
            throw new PageTextError(409, 'Text anchor changed. Read the page again.')
        }
        return live
    }
    // Bound the Myers trace on large replacements. The codec falls back to
    // replacing the changed span once the edit distance exceeds this budget.
    const originalChars = [...original]
    const budget = 128
    const diff = diffCodePoints(originalChars, [...draft], budget)
    const inserted = diff.inserts.flatMap(run => [...run.text])
    if (inserted.length + diff.deletes.length > budget) {
        const removed = new Set(diff.deletes.map(index => originalChars[index]))
        if (inserted.some(c => removed.has(c))) {
            throw new PageTextError(422, 'Split this edit into smaller changes to preserve text anchors')
        }
    }
    const deletes: CrdtId[] = []
    for (const index of diff.deletes) {
        const live = resolve(index)
        if (live.value !== null) deletes.push(live.id)
    }
    const inserts = diff.inserts.map(run => ({
        after: run.after < 0 ? null : resolve(run.after).id, text: run.text,
    }))
    if (!deletes.length && !inserts.length) return false
    if (deletes.length && current.rootTextBlock?.textItems.some(item => item.valueWire)) {
        throw new PageTextError(422, 'Cannot split a native text value with unknown fields')
    }
    try {
        if (!current.rootTextBlock) createRootText(current)
        if (deletes.length) deleteText(current, deletes)
        for (const run of inserts) insertText(current, run.after, run.text, { authorUuid: API_AUTHOR })
    } catch {
        throw new PageTextError(422, 'Native page cannot represent this edit')
    }
    return true
}
