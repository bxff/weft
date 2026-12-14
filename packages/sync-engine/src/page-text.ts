import {
    assertNoOpaqueRootText, createRootText, deleteText, diffCodePoints, insertText,
    crdtIdKey, linearizeRootText, RmDocument, rootTextCharPositions, type CrdtId,
} from '@weft/rm-format'

const SYSTEM_AUTHOR = '00000000-0000-0000-0000-000000000000'
export const MAX_TEXT_UNITS = 32_768
const MAX_NATIVE_POSITIONS = 131_072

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

function characters(doc: RmDocument, text: string) {
    const authors = doc.authorTable()
    const points = [...text]
    let visible = 0
    const root = doc.rootTextBlock
    const positions = root ? rootTextCharPositions(root.text) : []
    return positions.map(({ id, deleted }) => {
        const actor = id.part1 === 0 ? SYSTEM_AUTHOR : authors.get(id.part1)
        if (!actor) throw new PageTextError(422, 'Unknown native text author')
        return { key: `${actor}:${id.part2}`, id, value: deleted ? null : points[visible++] }
    })
}

type TextRun = { after: string | null; text: string; keys: string[] }
type TextChange = { added: { key: string; value: string }[]; removed: TextRun[] }

// Local Undo follows the committed characters, including when a previous
// Undo recreated a deleted character with a new native ID.
export class TextHistory {
    private changes = new WeakMap<object, TextChange>()
    private origins = new Map<string, string>()

    private visible(doc: RmDocument) {
        return characters(doc, pageText(doc)).flatMap(({ key, id, value }) =>
            value == null ? [] : [{ key: this.origins.get(key) ?? key, id, value }])
    }

    remember(mark: object, { before, after }: { before: RmDocument; after: RmDocument }, replay?: object) {
        const old = this.visible(before), next = this.visible(after)
        const prior = new Set(old.map(c => c.key)), kept = new Set(next.map(c => c.key))
        if (prior.size !== old.length || kept.size !== next.length) return
        const added = next.filter(c => !prior.has(c.key))
        const removed: TextRun[] = []
        let anchor: string | null = null
        for (const char of old) {
            const last = removed.at(-1)
            if (kept.has(char.key)) anchor = char.key
            else if (last?.after === anchor) {
                last.text += char.value
                last.keys.push(char.key)
            } else removed.push({ after: anchor, text: char.value, keys: [char.key] })
        }
        const restored = replay && this.changes.get(replay)?.removed
        if (restored) {
            const keys = restored.flatMap(r => r.keys)
            if (added.length !== keys.length || added.map(c => c.value).join('') !== restored.map(r => r.text).join('')) return
            added.forEach((char, i) => {
                this.origins.set(char.key, keys[i]!)
                char.key = keys[i]!
            })
        }
        this.changes.set(mark, { added, removed })
    }

    inverse(mark: object, doc: RmDocument) {
        const change = this.changes.get(mark)
        if (!change) return
        const { added, removed } = change
        const chars = this.visible(doc)
        const live = new Map(chars.map(c => [c.key, c]))
        if (live.size !== chars.length || added.some(c => live.get(c.key)?.value !== c.value) ||
            removed.some(c => c.after && !live.has(c.after))) return null
        return {
            deleteKeys: added.map(c => crdtIdKey(live.get(c.key)!.id)),
            inserts: removed.map(c => ({ afterKey: c.after && crdtIdKey(live.get(c.after)!.id), text: c.text })),
        }
    }
}

export function editPageText(base: RmDocument, current: RmDocument, draft: string, authorUuid: string): boolean {
    const original = pageText(base)
    if (original === draft) return false
    const source = characters(base, original).filter(c => c.value !== null)
    const currentChars = characters(current, pageText(current))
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
        for (const run of inserts) insertText(current, run.after, run.text, { authorUuid })
    } catch {
        throw new PageTextError(422, 'Native page cannot represent this edit')
    }
    return true
}
