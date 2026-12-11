import { useCallback, useLayoutEffect, useState } from 'react'
import { watchGuardedPageScope, type GuardedPageScope } from '../auth'
import { relaySnapshotRecovery, type RelaySnapshotDraft } from '../relay-snapshot-recovery'

type Recovery = ReturnType<typeof relaySnapshotRecovery>
type RecoveryPage = NonNullable<Awaited<ReturnType<Recovery['list']>>>

export function RelaySnapshotRecovery({ scope, docId, pageId, notebookSignal, downloadBytes }: {
    scope: GuardedPageScope
    docId: string
    pageId: string
    notebookSignal?: AbortSignal
    downloadBytes: (bytes: Uint8Array, filename: string, mime: string) => void
}) {
    const [client, setClient] = useState<Recovery | null>(null)
    const [draftPage, setDraftPage] = useState<RecoveryPage | null>(null)
    const [busy, setBusy] = useState(false)
    const [message, setMessage] = useState<string | null>(null)
    const [confirming, setConfirming] = useState<string | null>(null)

    const load = useCallback(async (recovery: Recovery, before?: number) => {
        setBusy(true)
        setMessage(null)
        try {
            const next = await recovery.list(before)
            if (!next || !recovery.current()) return
            setDraftPage(previous => before === undefined || !previous ? next : {
                ...next,
                drafts: [...previous.drafts, ...next.drafts.filter(draft => !previous.drafts.some(row => row.id === draft.id))],
            })
        } catch {
            if (recovery.current()) setMessage('Could not check for relay snapshot drafts.')
        } finally {
            if (recovery.current()) setBusy(false)
        }
    }, [])

    useLayoutEffect(() => {
        setClient(null)
        setDraftPage(null)
        setConfirming(null)
        if (notebookSignal?.aborted) return
        const lifetime = new AbortController()
        const recovery = relaySnapshotRecovery(scope, docId, pageId, lifetime.signal)
        const invalidate = () => {
            lifetime.abort()
            setClient(null)
            setDraftPage(null)
            setConfirming(null)
        }
        notebookSignal?.addEventListener('abort', invalidate, { once: true, signal: lifetime.signal })
        watchGuardedPageScope(() => { if (!recovery.current()) invalidate() }, lifetime.signal)
        if (recovery.current()) {
            setClient(recovery)
            void load(recovery)
        }
        return () => lifetime.abort()
    }, [scope, docId, pageId, notebookSignal, load])

    async function download(recovery: Recovery, draft: RelaySnapshotDraft) {
        setBusy(true)
        setMessage(null)
        try {
            const bytes = await recovery.download(draft)
            const suffix = draft.reason === 'stock-notebook' ? 'weft-recovery.json' : 'weft-snapshot'
            if (bytes && recovery.current()) downloadBytes(bytes, `${pageId}-${draft.id}.${suffix}`, 'application/octet-stream')
        } catch {
            if (recovery.current()) setMessage('Could not download the relay snapshot draft.')
        } finally {
            if (recovery.current()) setBusy(false)
        }
    }

    async function remove(recovery: Recovery, draft: RelaySnapshotDraft) {
        if (!recovery.current() || confirming !== draft.id) return
        setConfirming(null)
        setBusy(true)
        setMessage(null)
        try {
            if (await recovery.remove(draft) && recovery.current()) {
                setDraftPage(previous => previous && {
                    ...previous,
                    drafts: previous.drafts.filter(row => row.id !== draft.id),
                })
            }
        } catch {
            if (recovery.current()) setMessage('Could not remove the relay snapshot draft.')
        } finally {
            if (recovery.current()) setBusy(false)
        }
    }

    async function restore(recovery: Recovery, draft: RelaySnapshotDraft) {
        setBusy(true)
        setMessage(null)
        try {
            const id = await recovery.restore(draft)
            if (id && recovery.current()) setMessage('Recovered notebook saved in My files.')
        } catch {
            if (recovery.current()) setMessage('Could not restore the recovery notebook.')
        } finally {
            if (recovery.current()) setBusy(false)
        }
    }

    if (!client?.current() || (!busy && !message && !draftPage?.drafts.length && !draftPage?.nextBefore)) return null
    return (
        <section aria-label="Relay snapshot drafts">
            {draftPage?.drafts.length ? <p>Weft saved these drafts for recovery. The current page stays in place.</p> : null}
            {draftPage?.drafts.map(draft => <div key={draft.id}>
                <p>
                    <time dateTime={new Date(draft.createdAt).toISOString()}>{new Date(draft.createdAt).toLocaleString()}</time>{' '}
                    <button type="button" disabled={busy} onClick={() => void download(client, draft)}>Download relay draft</button>{' '}
                    {draft.reason === 'stock-notebook' && <button type="button" disabled={busy}
                        onClick={() => void restore(client, draft)}>Restore as notebook</button>}{' '}
                    <button type="button" disabled={busy} onClick={() => setConfirming(draft.id)}>Remove relay draft</button>
                </p>
                {confirming === draft.id && <div role="group" aria-label="Confirm draft removal">
                    Remove this saved draft from the relay?{' '}
                    <button type="button" disabled={busy} onClick={() => void remove(client, draft)}>Confirm removal</button>{' '}
                    <button type="button" onClick={() => setConfirming(null)}>Cancel</button>
                </div>}
            </div>)}
            {draftPage?.nextBefore != null && (
                <button type="button" disabled={busy} onClick={() => void load(client, draftPage.nextBefore!)}>Show older drafts</button>
            )}
            {busy && !draftPage && <p role="status">Checking for relay drafts…</p>}
            {message && <p role="alert">{message}{' '}
                <button type="button" disabled={busy} onClick={() => void load(client)}>Check again</button>
            </p>}
        </section>
    )
}
