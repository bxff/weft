import { useCallback, useLayoutEffect, useState } from 'react'
import { watchGuardedPageScope, type GuardedPageScope } from '../auth'
import { relaySnapshotRecovery, type RelaySnapshotDraft } from '../relay-snapshot-recovery'
import { recoveryInkPreview } from './recovery-ink-preview'

type Recovery = ReturnType<typeof relaySnapshotRecovery>
type RecoveryPage = NonNullable<Awaited<ReturnType<Recovery['list']>>>

export function RelaySnapshotRecovery({ scope, docId, pageId, notebookSignal, currentPageBytes, downloadBytes }: {
    scope: GuardedPageScope
    docId: string
    pageId: string
    notebookSignal?: AbortSignal
    currentPageBytes: () => Uint8Array | null
    downloadBytes: (bytes: Uint8Array, filename: string, mime: string) => void
}) {
    const [client, setClient] = useState<Recovery | null>(null)
    const [draftPage, setDraftPage] = useState<RecoveryPage | null>(null)
    const [busy, setBusy] = useState(false)
    const [message, setMessage] = useState<string | null>(null)
    const [confirming, setConfirming] = useState<string | null>(null)
    const [comparison, setComparison] = useState<{
        id: string
        images?: ReturnType<typeof recoveryInkPreview>
    } | null>(null)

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
        setComparison(null)
        if (notebookSignal?.aborted) return
        const lifetime = new AbortController()
        const recovery = relaySnapshotRecovery(scope, docId, pageId, lifetime.signal)
        const invalidate = () => {
            lifetime.abort()
            setClient(null)
            setDraftPage(null)
            setConfirming(null)
            setComparison(null)
        }
        notebookSignal?.addEventListener('abort', invalidate, { once: true, signal: lifetime.signal })
        watchGuardedPageScope(() => { if (!recovery.current()) invalidate() }, lifetime.signal)
        if (recovery.current()) {
            setClient(recovery)
            void load(recovery)
        }
        return () => lifetime.abort()
    }, [scope, docId, pageId, notebookSignal, load])

    async function compare(recovery: Recovery, draft: RelaySnapshotDraft) {
        if (comparison?.id === draft.id) {
            setComparison(null)
            return
        }
        setComparison({ id: draft.id })
        setBusy(true)
        setMessage(null)
        try {
            const bytes = await recovery.download(draft)
            if (!recovery.current()) return
            const live = currentPageBytes()
            const images = live && bytes && recoveryInkPreview(live, bytes, pageId, draft.reason === 'stock-notebook')
            setComparison({ id: draft.id, images })
        } catch {
            if (recovery.current()) setComparison({ id: draft.id, images: null })
        } finally {
            if (recovery.current()) setBusy(false)
        }
    }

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
                setComparison(previous => previous?.id === draft.id ? null : previous)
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
        <section className="wf-recovery" aria-label="Relay snapshot drafts">
            {draftPage?.drafts.length ? <>
                <h3>Saved drafts</h3>
                <p>Your current page stays open in the editor.</p>
            </> : null}
            {draftPage?.drafts.map(draft => {
                const notebook = draft.reason === 'stock-notebook'
                const selected = comparison?.id === draft.id ? comparison : null
                const saved = new Date(draft.createdAt)
                return <div className="wf-recovery-draft" key={draft.id}>
                    <div className="wf-recovery-draft-head">
                        <strong>{notebook ? 'Notebook copy' : 'Page draft'}</strong>
                        <time dateTime={saved.toISOString()}>{saved.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
                    </div>
                    {notebook && <p>Restoring saves a separate notebook in My files.</p>}
                    <div className="wf-recovery-actions">
                        <button type="button" disabled={busy} aria-expanded={!!selected}
                            onClick={() => void compare(client, draft)}>{selected ? 'Close comparison' : 'Compare handwriting'}</button>
                        <button type="button" disabled={busy} onClick={() => void download(client, draft)}>Download relay draft</button>
                        {notebook && <button type="button" disabled={busy}
                            onClick={() => void restore(client, draft)}>Restore as notebook</button>}
                        <button type="button" disabled={busy} onClick={() => setConfirming(draft.id)}>Remove relay draft</button>
                    </div>
                    {selected && <div aria-live="polite">
                        {selected.images ? <>
                            <div className="wf-recovery-compare">
                                <figure>
                                    <figcaption>Current page</figcaption>
                                    <img src={selected.images.current} alt="Handwriting on the current page" />
                                </figure>
                                <figure>
                                    <figcaption>Saved draft</figcaption>
                                    <img src={selected.images.saved} alt="Handwriting in the saved draft" />
                                </figure>
                            </div>
                            <p>Ink preview. Text, images, and page backgrounds are omitted.</p>
                        </> : <p>{selected.images === null ? 'Handwriting preview unavailable. You can still download the draft.' : 'Loading handwriting…'}</p>}
                    </div>}
                    {confirming === draft.id && <div role="group" aria-label="Confirm draft removal">
                        <p>Remove this saved draft from the relay?</p>
                        <div className="wf-recovery-actions">
                            <button type="button" disabled={busy} onClick={() => void remove(client, draft)}>Confirm removal</button>
                            <button type="button" onClick={() => setConfirming(null)}>Cancel</button>
                        </div>
                    </div>}
                </div>
            })}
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
