import { expect } from 'bun:test'
import {
    RmDocument, createRootText, crdtId, deleteText, insertText, linearizeRootText, rootTextCharPositions,
    type CrdtId,
} from '../src/index'

const WEB = 'c8050a7c-9999-4999-a999-000000000001'
const TABLET = 'aaaa0000-0000-4000-a000-000000000001'

type Save = (before: Uint8Array | undefined, after: Uint8Array, step: number) => Uint8Array
type Scalar = { char: string; author: string; clock: number }

// Model one entry per Unicode scalar. The device can address either UTF-16
// unit. A signed merge may renumber author slots, so follow UUIDs and clocks.
export function typedPageFlow(seed: number, save: Save = (_, bytes) => bytes) {
    let state = seed ^ 0x8badf00d
    const draw = (limit: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return Math.floor(state * limit / 0x100000000)
    }
    let doc = RmDocument.empty(WEB)
    createRootText(doc)
    const alphabet = ['🌱', 'ب', 'e\u0301', 'AB', '🖋️', '\n', '水', '𐐀Z']
    const model: Scalar[] = []
    const issued = new Set<string>()
    const key = (author: string, clock: number) => `${author}:${clock}`
    const locate = (entry: Scalar, offset = 0) => {
        const slot = [...doc.authorTable()].find(([, uuid]) => uuid === entry.author)
        if (!slot) throw new Error('Missing text author')
        return crdtId(slot[0], entry.clock + offset)
    }
    let bytes: Uint8Array | undefined
    const edit = (step: number) => {
        if (model.length && draw(3) === 0) {
            const [removed] = model.splice(draw(model.length), 1)
            deleteText(doc, [locate(removed!, draw(removed!.char.length))])
        } else {
            const text = alphabet[draw(alphabet.length)]!
            const index = draw(model.length + 1)
            const author = draw(2) ? WEB : TABLET
            const first = insertText(doc, index ? locate(model[index - 1]!) : null, text, { authorUuid: author })
            let offset = 0
            const added = Array.from(text, char => {
                const clock = first.part2 + offset
                for (let unit = 0; unit < char.length; unit++) {
                    const id = key(author, first.part2 + offset++)
                    expect(issued.has(id)).toBeFalse()
                    issued.add(id)
                }
                return { char, author, clock }
            })
            model.splice(index, 0, ...added)
        }
        bytes = save(bytes, doc.serialize(), step)
        doc = RmDocument.parse(bytes)
        const root = doc.tree().rootText!
        const text = linearizeRootText(root).map(p => p.spans.map(span => span.text).join('')).join('\n')
        expect(text).toBe(model.map(entry => entry.char).join(''))
        const authors = doc.authorTable()
        const identity = ({ id }: { id: CrdtId }) => key(authors.get(id.part1)!, id.part2)
        const visible = rootTextCharPositions(root).filter(position => !position.deleted)
        expect(visible.map(identity)).toEqual(model.map(entry => key(entry.author, entry.clock)))
        const units = rootTextCharPositions(root, { includeSurrogateTails: true })
        expect(units.map(identity).sort()).toEqual([...issued].sort())
    }
    for (let step = 0; step < 24; step++) {
        try {
            edit(step)
        } catch (cause) {
            console.error(`Typed page seed ${seed} failed after ${step + 1} edits`)
            throw cause
        }
    }
}
