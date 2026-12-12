/**
 * History panel: the page's edit timeline + one-click restore over /history
 * and /revert. Every edit is an op in the keep-all log, so any point is
 * restorable; a restore never deletes history (the revert is itself an op).
 * Canvas refreshes because /revert emits page.changed + ops.appended and the
 * op-mode session re-bootstraps from the pinned checkpoint.
 */

import {
    TldrawUiButton, TldrawUiButtonIcon, TldrawUiButtonLabel,
    TldrawUiDialogBody, TldrawUiDialogCloseButton, TldrawUiDialogFooter,
    TldrawUiDialogHeader, TldrawUiDialogTitle, useDialogs,
} from 'tldraw'
import { useCallback, useEffect, useRef, useState } from 'react'
import { announceDockOpen, focusDockTrigger, watchDock } from './dock'
import { History } from 'lucide-react'
import { apiBase, clerkPublishableKey, watchRelayChange } from '../settings'
import { getAuthToken, hostedAccountRequest, localPreferenceOwner, selfHostJwt } from '../auth'
import { ago, authorLabel, groupTimeline, type HistoryPoint, type TimelineRow } from './history-timeline'

type HistoryScope = { relay: string; provider: string; owner: string; revoked?: true; restoreToken?: string }
const scopeChanged = 'The account or relay changed. Reopen history before trying again.'

function historyScope(): HistoryScope | null {
    const relay = apiBase()
    const provider = clerkPublishableKey()
    const owner = localPreferenceOwner()
    return owner ? { relay, provider, owner } : null
}

function stillSelected({ relay, provider, owner, revoked }: HistoryScope): boolean {
    return !revoked && apiBase() === relay && clerkPublishableKey() === provider && localPreferenceOwner() === owner
}

async function scopedHistoryHeaders(scope: HistoryScope): Promise<Record<string, string>> {
    if (!stillSelected(scope)) throw new Error(scopeChanged)
    let token: string | null
    if (scope.provider) {
        const auth = await hostedAccountRequest()
        token = auth?.relay === scope.relay && auth.stillCurrent() ? auth.token : null
    } else {
        token = await getAuthToken()
        // A password relay has exactly one account; its token is scoped to its URL.
        if (token !== (scope.owner === 'self-hosted' ? selfHostJwt() : scope.owner)) token = null
    }
    if (!token || !stillSelected(scope)) throw new Error(scopeChanged)
    return { authorization: `Bearer ${token}` }
}

export function HistoryPanel({ docId, pageId }: { docId: string; pageId: string }) {
    const { addDialog, removeDialog } = useDialogs()
    const trigger = useRef<HTMLButtonElement>(null)
    useEffect(() => {
        const id = 'weft-page-history'
        const unwatch = watchDock('history', open => {
            if (open) addDialog({
                id,
                onClose: () => {
                    const button = trigger.current
                    // The SDK calls onClose before removing its focus trap.
                    requestAnimationFrame(() => requestAnimationFrame(() => focusDockTrigger(button)))
                },
                component: () => <HistoryDialog docId={docId} pageId={pageId} />,
            })
        })
        return () => {
            unwatch()
            removeDialog(id)
        }
    }, [addDialog, removeDialog, docId, pageId])

    return (
        <TldrawUiButton ref={trigger} type="icon" className="wf-dock-trigger wf-dock-history-trigger" title="Page history" tooltip="Page history"
            data-testid="history-toggle" aria-haspopup="dialog" onClick={() => announceDockOpen('history')}>
            <History aria-hidden="true" />
        </TldrawUiButton>
    )
}

function HistoryDialog({ docId, pageId }: { docId: string; pageId: string }) {
    const [rows, setRows] = useState<TimelineRow[]>([])
    const [head, setHead] = useState(0)
    // Truncation floor: points below it were deleted by retention and cannot
    // be restored (server answers 410). 0 = keep-all.
    const [floor, setFloor] = useState(0)
    // Newest snapshot's own seq: the checkpoint that is (part of) the current
    // state. Checkpoint restorability is judged against this, not the op head,
    // because tablet-authored checkpoints all share op seq 0.
    const [maxSnap, setMaxSnap] = useState(0)
    const [busy, setBusy] = useState<string | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [loadedScope, setLoadedScope] = useState<HistoryScope | null>(null)
    const [confirmClear, setConfirmClear] = useState<HistoryScope | null>(null)
    const [clearResult, setClearResult] = useState<string | null>(null)

    const reportError = useCallback((e: unknown) => {
        if (e instanceof Error && e.message === scopeChanged) {
            setLoadedScope(null)
            setConfirmClear(null)
            setRows([])
            setClearResult(null)
        }
        setError(e instanceof Error ? e.message : String(e))
    }, [])

    useEffect(() => {
        if (!loadedScope) return
        const listener = new AbortController()
        const check = () => {
            if (!stillSelected(loadedScope)) {
                // A detected switch also invalidates actions still awaiting a token.
                loadedScope.revoked = true
                reportError(new Error(scopeChanged))
            }
        }
        watchRelayChange(check, listener.signal)
        window.addEventListener('storage', check, { signal: listener.signal })
        return () => listener.abort()
    }, [loadedScope, reportError])

    const load = useCallback(async (expected?: HistoryScope) => {
        setError(null)
        setLoadedScope(null)
        setConfirmClear(null)
        try {
            const relay = apiBase()
            const provider = clerkPublishableKey()
            const initial = expected ?? historyScope()
            // A cold hosted tab can learn its owner from its first bearer.
            if (!initial) await getAuthToken()
            const scope = initial ?? historyScope()
            if (!scope || scope.relay !== relay || scope.provider !== provider) throw new Error(scopeChanged)
            const headers = await scopedHistoryHeaders(scope)
            if (!stillSelected(scope)) throw new Error(scopeChanged)
            const r = await fetch(
                `${scope.relay}/api/documents/${docId}/pages/${pageId}/history?limit=500`,
                { headers },
            )
            if (!r.ok) throw new Error(`history ${r.status}`)
            const body = (await r.json()) as {
                points: HistoryPoint[]
                head: number
                floor?: number
                restoreToken?: string
            }
            if (!stillSelected(scope)) throw new Error(scopeChanged)
            setLoadedScope({ ...scope, restoreToken: body.restoreToken })
            setRows(groupTimeline(body.points))
            setHead(body.head)
            setFloor(body.floor ?? 0)
            setMaxSnap(
                body.points.reduce((m, p) => Math.max(m, p.snapSeq ?? 0), 0),
            )
        } catch (e) {
            reportError(e)
        }
    }, [docId, pageId, reportError])

    useEffect(() => { void load() }, [load])

    const postHistory = useCallback(async (
        scope: HistoryScope, action: 'revert' | 'clear-history',
        target?: { toSeq: number } | { toSnapshot: number },
    ) => {
        const headers = await scopedHistoryHeaders(scope)
        if (!stillSelected(scope)) throw new Error(scopeChanged)
        if (target) headers['content-type'] = 'application/json'
        const r = await fetch(
            `${scope.relay}/api/documents/${docId}/pages/${pageId}/${action}`,
            { method: 'POST', headers, redirect: 'error', body: target && JSON.stringify({ ...target, restoreToken: scope.restoreToken }) },
        )
        if (!stillSelected(scope)) throw new Error(scopeChanged)
        if (action === 'revert' && r.status === 409) {
            throw new Error('This page changed. Reopen history to review the latest version.')
        }
        if (!r.ok) throw new Error(`${action} ${r.status}`)
        return r
    }, [docId, pageId])

    const restore = useCallback(
        async (target: { toSeq: number } | { toSnapshot: number }, key: string) => {
            if (!loadedScope) return
            setBusy(key)
            setError(null)
            setClearResult(null)
            try {
                await postHistory(loadedScope, 'revert', target)
                await load(loadedScope)
            } catch (e) {
                reportError(e)
            } finally {
                setBusy(null)
            }
        },
        [loadedScope, load, postHistory, reportError],
    )

    // Clear older history without touching the current page. Some checkpoints
    // stay available to offline tablets. Anything removed cannot be restored.
    const clearHistory = useCallback(async (scope: HistoryScope) => {
        setBusy('clear-history')
        setError(null)
        setClearResult(null)
        try {
            const r = await postHistory(scope, 'clear-history')
            const result = (await r.json()) as {
                opsDeleted: number
                snapshotsDeleted: number
                olderCheckpointsRetained?: boolean
            }
            if (!stillSelected(scope)) throw new Error(scopeChanged)
            const removed = result.opsDeleted > 0 || result.snapshotsDeleted > 0
            setClearResult(
                (removed ? 'Older history was removed.' : 'No history was removed.') +
                (result.olderCheckpointsRetained ? ' Older checkpoints were kept for sync.' : ''),
            )
            await load(scope)
        } catch (e) {
            reportError(e)
        } finally {
            setBusy(null)
        }
    }, [load, postHistory, reportError])

    return (
        <div data-testid="history-panel">
            <TldrawUiDialogHeader>
                <TldrawUiDialogTitle>Page history</TldrawUiDialogTitle>
                <TldrawUiDialogCloseButton />
            </TldrawUiDialogHeader>
            <TldrawUiDialogBody className="wf-history-versions">
            {error && (
                <div className="wf-dock-message" role="alert">{error}</div>
            )}
            {!error && rows.length === 0 && (
                <div className="wf-dock-message">No history yet</div>
            )}
            {rows.map((row, i) => {
                // Rows with a snapshot handle (checkpoints and merged
                // restore rows) restore by snapshot seq: op seqs can't
                // tell tablet pushes apart (all seq 0), and a stored
                // snapshot survives op truncation, so no floor check.
                // Restorable unless it is the current state. Edit runs
                // keep the op-seq path.
                const restorable =
                    row.snapSeq !== undefined
                        ? row.snapSeq !== maxSnap || head > row.seq
                        : row.seq < head && row.seq >= floor
                const busyKey = `${row.kind}-${row.snapSeq ?? row.seq}`
                const label = (
                    <TldrawUiButtonLabel>
                        {row.kind === 'edits'
                            ? `edits (${row.count})`
                            : row.kind === 'revert'
                              ? 'restored'
                              : 'checkpoint'}
                        {row.kind === 'edits' && (
                            <span className="wf-history-meta" style={{ marginLeft: 6 }}>
                                {authorLabel(row.author)}
                            </span>
                        )}
                    </TldrawUiButtonLabel>
                )
                // the newest non-restorable row is the current state
                const isCurrent = i === 0 && !restorable
                const when = (
                    <span className="wf-history-meta">
                        {busy === busyKey
                            ? '…'
                            : isCurrent ? 'Current' : ago(row.ts)}
                    </span>
                )
                // the whole row is the control: restorable rows click
                // to restore, the current state sits filled and inert
                if (!restorable) {
                    return (
                        <div
                            key={`${row.seq}-${row.kind}-${i}`}
                            data-testid="history-row"
                            className="wf-history-current"
                        >
                            <TldrawUiButtonIcon icon={isCurrent ? 'check' : 'none'} small />
                            {label}
                            {when}
                        </div>
                    )
                }
                return (
                    <TldrawUiButton
                        type="menu"
                        key={`${row.seq}-${row.kind}-${i}`}
                        data-testid="history-row"
                        data-restore={
                            row.snapSeq !== undefined ? `snap-${row.snapSeq}` : `${row.seq}`
                        }
                        disabled={busy !== null || loadedScope === null}
                        onClick={() =>
                            void restore(
                                row.snapSeq !== undefined
                                    ? { toSnapshot: row.snapSeq }
                                    : { toSeq: row.seq },
                                busyKey,
                            )
                        }
                        tooltip={`Restore this version · ${ago(row.ts)}`}
                    >
                        <TldrawUiButtonIcon icon="undo" small />
                        {label}
                        {when}
                    </TldrawUiButton>
                )
            })}
            </TldrawUiDialogBody>
            {rows.length > 0 && (
                <TldrawUiDialogFooter className="wf-history-footer">
                    <TldrawUiButton
                        type={confirmClear ? 'danger' : 'normal'}
                        data-testid="history-clear"
                        className="wf-history-clear"
                        data-confirm={!!confirmClear}
                        disabled={busy !== null || loadedScope === null}
                        onClick={() => {
                            if (confirmClear) {
                                setConfirmClear(null)
                                void clearHistory(confirmClear)
                            } else if (loadedScope && stillSelected(loadedScope)) {
                                setConfirmClear(loadedScope)
                            } else {
                                reportError(new Error(scopeChanged))
                            }
                        }}
                    >
                        <TldrawUiButtonLabel>
                            {confirmClear ? 'remove older history? this cannot be undone' : 'Clear history…'}
                        </TldrawUiButtonLabel>
                        <TldrawUiButtonIcon icon="trash" small />
                    </TldrawUiButton>
                    {clearResult && (
                        <div role="status" className="wf-history-meta" style={{ padding: '4px 8px' }}>
                            {clearResult}
                        </div>
                    )}
                </TldrawUiDialogFooter>
            )}
        </div>
    )
}
