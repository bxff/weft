import { atom, type Editor } from 'tldraw'

type InkPaint = false | 'canvas' | 'batch'
const owners = new WeakMap<Editor, ReturnType<typeof atom<InkPaint>>>()
const highlights = new WeakMap<Editor, ReturnType<typeof atom<boolean>>>()
const openings = new WeakMap<Editor, ReturnType<typeof atom<boolean>>>()

export function paperProPaint(editor: Editor) {
    let owner = owners.get(editor)
    if (!owner) {
        owner = atom<InkPaint>('Paper Pro native paint', false)
        owners.set(editor, owner)
    }
    return owner
}

export function paperProOpeningReservation(editor: Editor) {
    let reserved = openings.get(editor)
    if (!reserved) {
        reserved = atom<boolean>('Paper Pro ink reserved during opening', false)
        openings.set(editor, reserved)
    }
    return reserved
}

export function paperProHighlights(editor: Editor) {
    let owner = highlights.get(editor)
    if (!owner) {
        owner = atom<boolean>('PDF highlights in native paint', false)
        highlights.set(editor, owner)
    }
    return owner
}
