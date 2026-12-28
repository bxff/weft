import {
    assertNoOpaqueRootText, createRootText, deleteText, diffCodePoints, insertText,
    crdtIdKey, linearizeRootText, RmDocument, rootTextCharPositions, rootTextIdentity, type CrdtId,
} from '@weft/rm-format'
import { sameBytes } from './storage'
import { SYSTEM_AUTHOR } from './refs'

export const MAX_TEXT_UNITS = 32_768
const MAX_NATIVE_POSITIONS = 131_072

export class PageTextError extends Error {
    constructor(readonly status: 404 | 409 | 413 | 422, message: string) { super(message) }
}

export function checkText(draft: string) {
    if (typeof draft !== 'string' || /[\ud800-\udfff]/u.test(draft))
        throw new PageTextError(422, 'The text contains an invalid character.')
    if (draft.length > MAX_TEXT_UNITS)
        throw new PageTextError(413, 'Paste up to 32,768 characters at a time.')
}

// Compact deletions can exceed the layout budget after two valid edits
// merge. Ink still needs the original runs to allocate collision-free IDs.
export function textFits(doc: RmDocument, expandDeleted = true) {
    const size = doc.rootTextBlock?.textItems.reduce((n, item) =>
        n + Math.max(expandDeleted ? item.deletedLength : 1, typeof item.value === 'string' ? item.value.length : 1), 0)
    return (size ?? 0) <= MAX_NATIVE_POSITIONS
}

export function parseTextPage(bytes: Uint8Array, allowInkOnly: boolean | 'preview' = false) {
    try {
        const doc = RmDocument.parse(bytes, { readOnly: allowInkOnly === 'preview' })
        assertNoOpaqueRootText(doc)
        // Resolve all native root records before using text-anchored ink.
        requireTextLayout(doc, !!allowInkOnly)
        return doc
    } catch (error) {
        if (error instanceof PageTextError) throw error
        throw new PageTextError(422, 'Page has unsupported native text')
    }
}

export function requireTextLayout(doc: RmDocument, allowInkOnly = false) {
    if (textFits(doc)) return doc.rootTextBlock?.text
    if (allowInkOnly && textFits(doc, false) && !doc.anchoredGroups().length) return undefined
    throw new PageTextError(413, 'Page exceeds the text editing limit')
}

export function pageText(doc: RmDocument): string {
    const text = requireTextLayout(doc)
    return text ? linearizeRootText(text).map(p => p.spans.map(s => s.text).join('')).join('\n') : ''
}

function characters(doc: RmDocument, text: string) {
    const authors = doc.authorTable()
    const points = [...text]
    let visible = 0
    const root = doc.rootTextBlock
    const positions = root ? rootTextCharPositions(root.text) : []
    if (positions.some(c => c.displayOnly)) {
        throw new PageTextError(422, 'The page has a split Unicode character that cannot be edited safely.')
    }
    if (positions.reduce((length, char) => length + Number(!char.deleted), 0) !== points.length) {
        throw new PageTextError(422, 'Weft couldn’t match the text to the native character positions.')
    }
    return positions.map(({ id, deleted }) => {
        const actor = id.part1 === 0 ? SYSTEM_AUTHOR : authors.get(id.part1)
        if (!actor) throw new PageTextError(422, 'Unknown native text author')
        return { key: `${actor.toLowerCase()}:${id.part2}`, id, value: deleted ? null : points[visible++] }
    })
}

type TextRun = { after: string | null; text: string; keys: string[] }
type TextChange = {
    added: { key: string; value: string }[]
    removed: TextRun[]
    formatted: boolean
    styles?: { style: number; sizeCode?: number; indentLevel?: number }[]
    before: symbol
    after: symbol
}

// Local Undo follows the committed characters, including when a previous
// Undo recreated a deleted character with a new native ID.
export class TextHistory {
    private changes = new WeakMap<object, WeakMap<object, TextChange>>()
    private origins = new Map<string, string>()
    private current?: { id: symbol; bytes: Uint8Array; authors: string }

    // Keep only the latest native text. A local inverse can restore a previous
    // state under new IDs. An identical-looking edit from a peer cannot.
    observe(doc: RmDocument, restored?: symbol): symbol {
        const { bytes, authors } = rootTextIdentity(doc.rootTextBlock, doc.authorTable())
        if (!restored && this.current?.authors === authors && sameBytes(this.current.bytes, bytes)) return this.current.id
        this.current = { id: restored ?? Symbol(), bytes, authors }
        return this.current.id
    }

    private visible(doc: RmDocument, deleted?: Set<string>) {
        return characters(doc, pageText(doc)).flatMap(({ key, id, value }) => {
            const origin = this.origins.get(key) ?? key
            if (value === null) deleted?.add(origin)
            return value == null ? [] : [{ key: origin, id, value }]
        })
    }

    remember(mark: object, priorMark: object, { before, after }: { before: RmDocument; after: RmDocument }, formatted: boolean) {
        const old = this.visible(before), next = this.visible(after)
        const prior = new Set(old.map(c => c.key)), kept = new Set(next.map(c => c.key))
        if (prior.size !== old.length || kept.size !== next.length) return
        const added = next.filter(c => !prior.has(c.key))
        const removed: TextRun[] = []
        let anchor: string | null = null
        for (const char of old) {
            const last = removed.at(-1)
            if (kept.has(char.key)) anchor = char.key
            else if (last?.after === anchor && last.text.length + char.value.length <= MAX_TEXT_UNITS) {
                last.text += char.value
                last.keys.push(char.key)
            } else removed.push({ after: anchor, text: char.value, keys: [char.key] })
        }
        const replay = this.changes.get(priorMark)?.get(mark)
        const restored = replay?.removed
        if (restored) {
            const keys = restored.flatMap(r => r.keys)
            if (added.length !== keys.length || added.map(c => c.value).join('') !== restored.map(r => r.text).join('')) return
            added.forEach((char, i) => {
                this.origins.set(char.key, keys[i]!)
                char.key = keys[i]!
            })
        }
        const start = this.observe(before)
        const end = this.observe(after, replay?.after === start ? replay.before : undefined)
        let edges = this.changes.get(mark)
        if (!edges) this.changes.set(mark, edges = new WeakMap())
        // A heading or bullet can hide an earlier checkbox code. The
        // editor tree alone cannot reconstruct that combination on Undo.
        // Only retain style fields from a trusted, committed native edit.
        const styles = formatted && before.rootTextBlock
            ? linearizeRootText(before.rootTextBlock.text).map(({ style, sizeCode, indentLevel }) => ({
                style, ...(sizeCode !== undefined && { sizeCode }), ...(indentLevel !== undefined && { indentLevel }),
            })) : undefined
        // A newly created column has no native rows. Undoing its first
        // insertion leaves one empty row with a deleted character opener.
        edges.set(priorMark, { added, removed, formatted, before: start, after: end, ...(styles?.length && { styles }) })
    }

    inverse(from: object, to: object, doc: RmDocument) {
        // A skipped Undo must not grant a Redo, or vice versa.
        this.changes.get(to)?.delete(from)
        const change = this.changes.get(from)?.get(to)
        if (!change || (change.formatted && this.observe(doc) !== change.after)) return null
        const { added, removed, formatted } = change
        // A peer can restore an earlier revision while this editor keeps
        // its Undo stack. Restore only characters still known to be deleted.
        const deleted = new Set<string>()
        const chars = this.visible(doc, deleted)
        const live = new Map(chars.map(c => [c.key, c]))
        if (live.size !== chars.length || added.some(c => live.get(c.key)?.value !== c.value) ||
            removed.some(c => c.after && !live.has(c.after) ||
                c.keys.some(key => live.has(key) || !deleted.has(key)))) return null
        return {
            formatted,
            styles: change.styles,
            deleteKeys: added.map(c => crdtIdKey(live.get(c.key)!.id)),
            // A deletion may span several valid pastes. Insert the last
            // chunk first so each earlier chunk goes beside the same anchor.
            inserts: [...removed].reverse().map(c => ({ afterKey: c.after && crdtIdKey(live.get(c.after)!.id), text: c.text })),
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
