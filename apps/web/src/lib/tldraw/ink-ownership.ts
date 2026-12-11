import { atom, type Editor } from 'tldraw'

type InkPaint = false | 'canvas' | 'batch'
const owners = new WeakMap<Editor, ReturnType<typeof atom<InkPaint>>>()

export function paperProPaint(editor: Editor) {
    let owner = owners.get(editor)
    if (!owner) {
        owner = atom<InkPaint>('Paper Pro native paint', false)
        owners.set(editor, owner)
    }
    return owner
}
