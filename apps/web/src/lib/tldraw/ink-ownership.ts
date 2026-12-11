import { atom, type Editor } from 'tldraw'

const owners = new WeakMap<Editor, ReturnType<typeof atom<boolean>>>()

export function paperProPaint(editor: Editor) {
    let owner = owners.get(editor)
    if (!owner) {
        owner = atom('Paper Pro native paint', false)
        owners.set(editor, owner)
    }
    return owner
}
