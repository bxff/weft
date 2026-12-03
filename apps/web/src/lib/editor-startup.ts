import type { PreparedPageSnapshot } from '@weft/sync-engine'
import { guardedPageScope, libraryViewScope, type GuardedPageScope } from './auth'
import { guardedReplicaStorage, idb } from './idb'
import { isCurrentTransport, transport } from './transport'

/** This read shares the editor lifetime and never updates the local replica. */
export function prepareEditorSnapshot(docId: string, pageId: string, account?: GuardedPageScope) {
    const lifetime = new AbortController()
    const signal = lifetime.signal
    const read = async (): Promise<PreparedPageSnapshot | null> => {
        const scope = libraryViewScope()
        if (!scope) return null
        const current = () => !signal.aborted && libraryViewScope() === scope &&
            (!account || guardedPageScope()?.key === account.key)
        const storage = account ? guardedReplicaStorage(account.key) : idb
        if (!current() || await storage.get(`page/${docId}/${pageId}/state`) || !current()) return null
        const source = transport()
        let proof: Omit<PreparedPageSnapshot, 'snapshot'> | undefined
        const snapshot = await source.getSnapshot(docId, pageId, undefined, (authority, owner, guardedSave, checkpoint) => {
            if (authority && owner === scope && checkpoint && checkpoint.kind !== 'unchanged') {
                proof = { authority, scope, ...(guardedSave !== undefined && { guardedSave }), checkpoint }
            }
        }, { signal, canSend: bearer => !!bearer && current() && libraryViewScope(bearer) === scope })
        return current() && isCurrentTransport(source) && proof ? { ...proof, snapshot } : null
    }
    let pending: Promise<PreparedPageSnapshot | null> | undefined = read().catch(() => null)
    return {
        docId, pageId, account,
        take: () => {
            const result = pending
            pending = undefined
            return result ?? Promise.resolve(null)
        },
        cancel: () => {
            pending = undefined
            lifetime.abort()
        },
    }
}

export type EditorSnapshot = ReturnType<typeof prepareEditorSnapshot>
