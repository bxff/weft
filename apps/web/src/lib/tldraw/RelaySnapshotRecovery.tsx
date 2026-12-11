import {
    TldrawUiButton, TldrawUiButtonIcon, TldrawUiButtonLabel,
    TldrawUiDialogBody, TldrawUiDialogCloseButton, TldrawUiDialogFooter,
    TldrawUiDialogHeader, TldrawUiDialogTitle, useDialogs,
} from 'tldraw'
import { useLayoutEffect, useRef, useState } from 'react'
import { watchGuardedPageScope, type GuardedPageScope } from '../auth'
import { relaySnapshotRecovery, type RelaySnapshotDraft } from '../relay-snapshot-recovery'
import { focusDockTrigger } from './dock'
import { ago } from './history-timeline'
import { MAX_RECOVERY_PREVIEW_BYTES, recoveryInkPreview, type RecoveryVersionPreview } from './recovery-ink-preview'

type Recovery = ReturnType<typeof relaySnapshotRecovery>
type RecoveryPage = NonNullable<Awaited<ReturnType<Recovery['list']>>>
type RecoveryProps = {
    scope: GuardedPageScope
    docId: string
    pageId: string
    notebookSignal?: AbortSignal
    currentPageBytes: () => Uint8Array | null
    downloadBytes: (bytes: Uint8Array, filename: string, mime: string) => void
}

const dialogId = 'weft-saved-drafts'

export function RelaySnapshotRecovery({ scope, docId, pageId, notebookSignal, currentPageBytes, downloadBytes }: RecoveryProps) {
    const { addDialog, removeDialog } = useDialogs()
    const trigger = useRef<HTMLButtonElement>(null)
    const [draftPage, setDraftPage] = useState<RecoveryPage | null>(null)
    const [error, setError] = useState(false)
    const [attempt, setAttempt] = useState(0)
    const [reviewing, setReviewing] = useState(false)

    useLayoutEffect(() => {
        setDraftPage(null)
        setError(false)
        if (notebookSignal?.aborted) return
        const lifetime = new AbortController()
        const recovery = relaySnapshotRecovery(scope, docId, pageId, lifetime.signal)
        const invalidate = () => {
            lifetime.abort()
            removeDialog(dialogId)
            setDraftPage(null)
            setError(false)
        }
        notebookSignal?.addEventListener('abort', invalidate, { once: true, signal: lifetime.signal })
        watchGuardedPageScope(() => { if (!recovery.current()) invalidate() }, lifetime.signal)
        if (recovery.current()) {
            void recovery.list().then(result => {
                if (result && recovery.current()) setDraftPage(result)
            }, () => {
                if (recovery.current()) setError(true)
            })
        }
        return () => {
            lifetime.abort()
            removeDialog(dialogId)
        }
    }, [scope, docId, pageId, notebookSignal, removeDialog, attempt])

    function review() {
        if (!draftPage || notebookSignal?.aborted) return
        const lifetime = new AbortController()
        const recovery = relaySnapshotRecovery(scope, docId, pageId, lifetime.signal)
        if (!recovery.current()) return
        const syncTrigger = trigger.current?.closest('.wf-dock')?.querySelector<HTMLButtonElement>('.wf-sync-button')
        setReviewing(true)
        addDialog({
            id: dialogId,
            component: () => <RecoveryDialog
                recovery={recovery} initialPage={draftPage} pageId={pageId}
                currentPageBytes={currentPageBytes} downloadBytes={downloadBytes}
                onPageChange={setDraftPage} />,
            onClose: () => {
                lifetime.abort()
                setReviewing(false)
                requestAnimationFrame(() => requestAnimationFrame(() => focusDockTrigger(trigger.current ?? syncTrigger ?? null)))
            },
        })
    }

    if (error) return <p role="alert">Couldn’t check for saved drafts.{' '}
        <button type="button" onClick={() => setAttempt(value => value + 1)}>Check again</button>
    </p>
    if (!draftPage?.drafts.length && !reviewing) return null
    return <TldrawUiButton ref={trigger} type="menu" className="wf-recovery-trigger" aria-haspopup="dialog"
        aria-expanded={reviewing} onClick={review}>
        <TldrawUiButtonLabel>Review saved drafts</TldrawUiButtonLabel>
        <TldrawUiButtonIcon icon="chevron-right" small />
    </TldrawUiButton>
}

function RecoveryDialog({
    recovery, initialPage, pageId, currentPageBytes, downloadBytes, onPageChange,
}: Pick<RecoveryProps, 'pageId' | 'currentPageBytes' | 'downloadBytes'> & {
    recovery: Recovery
    initialPage: RecoveryPage
    onPageChange: (page: RecoveryPage) => void
}) {
    const [page, setPage] = useState(initialPage)
    const [selectedId, setSelectedId] = useState(initialPage.drafts[0]?.id)
    const [preview, setPreview] = useState<ReturnType<typeof recoveryInkPreview>>()
    const [currentTag, setCurrentTag] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    const [message, setMessage] = useState('')
    const [confirmRemoval, setConfirmRemoval] = useState(false)
    const selected = page.drafts.find(draft => draft.id === selectedId) ?? page.drafts[0]
    const notebook = selected?.reason === 'stock-notebook'

    useLayoutEffect(() => {
        setPreview(undefined)
        setCurrentTag(null)
        if (!selected) return
        let active = true
        void (async () => {
            const [reviewed, bytes] = await Promise.all([
                recovery.readCurrent(selected).catch(() => null),
                selected.size <= MAX_RECOVERY_PREVIEW_BYTES ? recovery.download(selected) : null,
            ])
            if (!active || !recovery.current()) return
            const live = reviewed?.bytes ?? currentPageBytes()
            setCurrentTag(reviewed?.etag ?? null)
            setPreview(live && bytes ? recoveryInkPreview(live, bytes, pageId, selected.reason === 'stock-notebook') : null)
        })().catch(() => {
            if (active && recovery.current()) setPreview(null)
        })
        return () => { active = false }
    }, [recovery, selected, pageId, currentPageBytes])

    function updatePage(next: RecoveryPage) {
        setPage(next)
        onPageChange(next)
    }

    async function loadOlder(before: number) {
        setBusy(true)
        setMessage('')
        try {
            const next = await recovery.list(before)
            if (!next || !recovery.current()) return
            updatePage({ ...next, drafts: [...page.drafts, ...next.drafts.filter(draft => !page.drafts.some(row => row.id === draft.id))] })
        } catch {
            if (recovery.current()) setMessage('Couldn’t load older drafts.')
        } finally {
            if (recovery.current()) setBusy(false)
        }
    }

    async function download(draft: RelaySnapshotDraft) {
        setBusy(true)
        setMessage('')
        try {
            const bytes = await recovery.download(draft)
            const suffix = draft.reason === 'stock-notebook' ? 'weft-recovery.json' : 'weft-snapshot'
            if (bytes && recovery.current()) downloadBytes(bytes, `${pageId}-${draft.id}.${suffix}`, 'application/octet-stream')
        } catch {
            if (recovery.current()) setMessage('Couldn’t download this draft.')
        } finally {
            if (recovery.current()) setBusy(false)
        }
    }

    async function remove(draft: RelaySnapshotDraft) {
        if (!recovery.current() || !confirmRemoval) return
        setConfirmRemoval(false)
        setBusy(true)
        setMessage('')
        try {
            if (await recovery.remove(draft) && recovery.current()) {
                updatePage({ ...page, drafts: page.drafts.filter(row => row.id !== draft.id) })
            }
        } catch {
            if (recovery.current()) setMessage('Couldn’t remove this draft.')
        } finally {
            if (recovery.current()) setBusy(false)
        }
    }

    async function restore(draft: RelaySnapshotDraft) {
        setBusy(true)
        setMessage('')
        try {
            const id = await recovery.restore(draft)
            if (id && recovery.current()) setMessage('Recovered notebook saved in My files.')
        } catch {
            if (recovery.current()) setMessage('Couldn’t restore this notebook copy.')
        } finally {
            if (recovery.current()) setBusy(false)
        }
    }

    async function combine(draft: RelaySnapshotDraft, fingerprint: string) {
        setBusy(true)
        setMessage('')
        try {
            const result = await recovery.combine(draft, fingerprint)
            if (result && recovery.current()) setMessage(result.pages === 1
                ? 'Combined page saved in My files.'
                : result.pages === 2 ? 'Both versions saved as separate pages in My files.' : 'Combined notebook saved in My files.')
        } catch (error) {
            if (recovery.current()) setMessage(error instanceof Error ? error.message : 'Couldn’t combine these versions.')
        } finally {
            if (recovery.current()) setBusy(false)
        }
    }

    return (
        <>
            <TldrawUiDialogHeader>
                <TldrawUiDialogTitle>Saved drafts</TldrawUiDialogTitle>
                <TldrawUiDialogCloseButton />
            </TldrawUiDialogHeader>
            <TldrawUiDialogBody className="wf-history-versions wf-recovery-versions">
                {page.drafts.map(draft => <TldrawUiButton key={draft.id} type="menu" aria-pressed={draft.id === selected?.id}
                    disabled={busy} onClick={() => {
                        setSelectedId(draft.id)
                        setConfirmRemoval(false)
                        setMessage('')
                    }}>
                    <TldrawUiButtonIcon icon={draft.id === selected?.id ? 'check' : 'none'} small />
                    <TldrawUiButtonLabel>{draft.reason === 'stock-notebook' ? 'Notebook copy' : 'Page draft'}</TldrawUiButtonLabel>
                    <time className="wf-history-meta" dateTime={new Date(draft.createdAt).toISOString()}>{ago(draft.createdAt)}</time>
                </TldrawUiButton>)}
                {page.nextBefore !== null && <TldrawUiButton type="menu" disabled={busy} onClick={() => {
                    if (page.nextBefore !== null) void loadOlder(page.nextBefore)
                }}>
                    <TldrawUiButtonLabel>Show older drafts</TldrawUiButtonLabel>
                </TldrawUiButton>}
                {selected ? <div className="wf-recovery-preview" aria-live="polite">
                    {preview ? <>
                        <div className="wf-recovery-compare">
                            <VersionPreview title="Current page" alt="Handwriting on the current page" version={preview.current} />
                            <VersionPreview title="Saved draft" alt="Handwriting in the saved draft" version={preview.saved} />
                        </div>
                    </> : <p className="wf-history-meta">{preview === null ? 'Page preview unavailable.' : 'Loading preview…'}</p>}
                </div> : <div className="wf-dock-message">No saved drafts</div>}
                {message && <div className="wf-dock-message" role="status">{message}</div>}
            </TldrawUiDialogBody>
            {selected && <TldrawUiDialogFooter className="wf-recovery-footer">
                <div className="tlui-dialog__footer__actions">
                    {confirmRemoval ? <>
                        <span>Remove this saved draft?</span>
                        <TldrawUiButton type="normal" onClick={() => setConfirmRemoval(false)}>Cancel</TldrawUiButton>
                        <TldrawUiButton type="danger" onClick={() => void remove(selected)}>Confirm removal</TldrawUiButton>
                    </> : <>
                        <TldrawUiButton type="icon" className="wf-recovery-remove" aria-label="Remove draft" tooltip="Remove draft"
                            disabled={busy} onClick={() => setConfirmRemoval(true)}>
                            <TldrawUiButtonIcon icon="trash" small />
                        </TldrawUiButton>
                        <TldrawUiButton type="normal" disabled={busy} onClick={() => void download(selected)}>
                            Download
                        </TldrawUiButton>
                        {notebook && <TldrawUiButton type="normal" disabled={busy} onClick={() => void restore(selected)}>
                            Restore as notebook
                        </TldrawUiButton>}
                        <TldrawUiButton type="primary" disabled={busy || !currentTag}
                            tooltip="Combine into a new notebook" onClick={() => {
                                if (currentTag) void combine(selected, currentTag)
                            }}>
                            Combine
                        </TldrawUiButton>
                    </>}
                </div>
            </TldrawUiDialogFooter>}
        </>
    )
}

function VersionPreview({ title, alt, version }: { title: string; alt: string; version: RecoveryVersionPreview }) {
    return <figure>
        <figcaption>{title}</figcaption>
        <img src={version.image} alt={alt} />
        {version.text && <p className="wf-recovery-text">{version.text}</p>}
        <p className="wf-history-meta">
            {version.layers} {version.layers === 1 ? 'layer' : 'layers'}
            {version.images > 0 && ` · ${version.images} linked ${version.images === 1 ? 'image' : 'images'}`}
        </p>
    </figure>
}
