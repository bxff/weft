import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronLeft, ChevronRight, Download, RefreshCw } from 'lucide-react'
import { NotebookPdf } from '../src/lib/pdf-render'
import { downloadBytes } from '../src/lib/download'
import { call, decode, encode, explain, type Item, type Paper } from './api'
import { startTiming, type Timing, type TimingStage } from '../../../packages/sync-engine/src/local-timing'
import type { TimingHistory } from '../src/lib/local-timing'

type Editor = Awaited<ReturnType<typeof import('./page').mountPage>>
type Recovery = Pick<Paper, 'base' | 'version' | 'ink' | 'overlay'> & { doc: string; page: string }
type Props = {
    doc: Item; profile: string; readOnly: boolean; update?: boolean; close(): void
    opening: Timing; timings: TimingHistory | undefined
}
const confirmations = { copy: 'copy-strokes', send: 'send-page', archive: 'archive-draft' }
const labels = {
    detached: 'Draft only', original: 'On this Mac', draft: 'Draft on this Mac', received: 'Seen by reMarkable',
    waiting: 'Waiting for reMarkable', indexing: 'Updating in reMarkable', conflict: 'Two copies', review: 'Review handoff',
}

export function Reader({ doc, profile, readOnly, update, close, opening, timings }: Props) {
    const host = useRef<HTMLDivElement>(null)
    const confirm = useRef<HTMLDialogElement>(null)
    const [pdf] = useState(() => new NotebookPdf())
    const current = useRef<AbortController | undefined>(undefined)
    const editor = useRef<Editor | undefined>(undefined)
    const pending = useRef<Promise<void> | undefined>(undefined)
    const version = useRef('')
    const drawing = useRef<Uint8Array | undefined>(undefined)
    const [pages, setPages] = useState<string[]>([])
    const [page, setPage] = useState('')
    const [data, setData] = useState<Paper>()
    const [mode, setMode] = useState<keyof typeof confirmations | 'reload'>('send')
    const [manageApp, setManageApp] = useState(true)
    const [needsOpen, setNeedsOpen] = useState(false)
    const [sending, setSending] = useState(false)
    const [pickupChanged, setPickupChanged] = useState(false)
    const [unsaved, setUnsaved] = useState<Recovery>()
    const [local, setLocal] = useState(false)
    const [loading, setLoading] = useState(true)
    const [saving, setSaving] = useState(false)
    const [leaving, setLeaving] = useState(false)
    const [error, setError] = useState('')
    const selected = { profile, doc: doc.id, page }
    const index = pages.indexOf(page)
    const conflict = data?.state === 'conflict'
    const review = data?.state === 'review'
    const comparison = data?.comparison
    const count = comparison?.local
    const additions = count === undefined ? 'the extra strokes' : count === 1 ? '1 stroke' : count + ' strokes'
    const canResolve = !readOnly && conflict && !local && !loading && !error &&
        comparison?.desktopReady && editor.current?.previewComplete

    function dispose() {
        current.current?.abort()
        editor.current = undefined
    }
    async function show(preferred?: string, {
        view, needsOpen = false, timing = startTiming('macOpen'), sent,
    }: { view?: 'local' | 'desktop'; needsOpen?: boolean; timing?: Timing; sent?: Timing } = {}) {
        let stage: TimingStage = 'openNotebook'
        dispose()
        const request = current.current = new AbortController()
        const { signal } = request
        setError('')
        setLoading(true)
        setPickupChanged(false)
        setNeedsOpen(needsOpen)
        setSaving(false)
        setUnsaved(undefined)
        setData(undefined)
        try {
            const book = { profile, doc: doc.id }
            const [module, document] = await Promise.all([
                import('./page'), call<{ content: string }>('document', book, signal),
            ])
            const ids = await module.pageIds(decode(document.content))
            signal.throwIfAborted()
            const next = preferred ?? ids[0]
            setPages(ids)
            setPage(next && ids.includes(next) ? next : '')
            if (!ids.length) throw Error('There are no downloaded pages in this document.')
            if (!next || !ids.includes(next)) throw Error('This page is no longer in the document. Select another page.')
            const address = { ...book, page: next }
            timing?.end(stage)
            stage = 'readDraft'
            const paper = await call<Paper>('page', address, signal)
            timing?.end(stage)
            stage = 'checkDraft'
            if (document.content !== paper.content) {
                // Use one snapshot for both the selector and drawing. A
                // reading-position update shouldn't interrupt opening.
                const currentIds = await module.pageIds(decode(paper.content))
                signal.throwIfAborted()
                setPages(currentIds)
                if (!currentIds.includes(next)) throw Error('This page is no longer in the document. Select another page.')
            }
            signal.throwIfAborted()
            // Installing a handoff rotates the draft version. Use the same
            // checked desktop state as the reader, never the app launch.
            sent?.finish(paper.state === 'received' ? 'received' :
                paper.state === 'waiting' || paper.state === 'indexing' ? 'waiting' : 'deferred', 'refresh')
            version.current = paper.version
            const preview = !!paper.other && (view === 'local' || (!view && !!paper.unsent))
            const detached = paper.state === 'detached' || (preview && !paper.comparison?.bound)
            drawing.current = decode(preview ? paper.other! : paper.ink)
            timing?.end(stage)
            stage = 'preparePage'
            setLocal(preview)
            setData(paper)
            async function persist(ink: Uint8Array, overlay: Uint8Array) {
                if (paper.state === 'detached') throw Error('This draft is read only.')
                const next = { ...address, base: paper.base, version: version.current, ink: encode(ink), overlay: encode(overlay) }
                let saved: { version: string; state: 'draft' | 'received' | 'waiting' }
                try {
                    saved = await call<typeof saved>('save', next, signal)
                } catch (reason) {
                    signal.throwIfAborted()
                    // A dropped response can hide a successful write. Only
                    // acknowledge the exact ink, overlay and desktop base.
                    const latest = await call<Paper>('page', address, signal).catch(() => undefined)
                    signal.throwIfAborted()
                    if (!latest?.version || !(latest.state === 'draft' || latest.state === 'received' || latest.state === 'waiting') ||
                        latest.base !== next.base ||
                        latest.ink !== next.ink || latest.overlay !== next.overlay) {
                        // A rejected save may be the only copy of an
                        // editable shape. Retain its exact failed request
                        // without exporting the private session or profile.
                        const { doc, page, base, version, ink, overlay } = next
                        setUnsaved({ doc, page, base, version, ink, overlay })
                        throw reason
                    }
                    saved = { version: latest.version, state: latest.state }
                }
                signal.throwIfAborted()
                version.current = saved.version
                drawing.current = ink
                setUnsaved(undefined)
                setData(prev => !prev || prev.state === 'detached' ? prev : { ...prev, ...saved })
            }
            const mounted = await module.mountPage(host.current!, {
                ...timings && { timings },
                prepared() { timing?.end('preparePage'); stage = 'openEditor' },
                doc: doc.id, page: next, content: decode(paper.content), ink: drawing.current,
                overlay: decode(preview ? paper.otherOverlay! : paper.overlay), detached, focus: paper.focus,
                disconnected() {
                    if (signal.aborted) return
                    editor.current = undefined
                    if (!pending.current) setSaving(false)
                    setError('Editor disconnected. Refresh the page to reopen your draft.')
                },
                pdf, pdfHash: paper.pdfHash,
                readOnly: readOnly || detached || paper.missingAssets || ['conflict', 'review', 'indexing'].includes(paper.state), signal,
                asset: (name, active) => detached ? Promise.resolve(undefined) :
                    call<Uint8Array>('asset', { ...address, base: paper.base!, name, pdfHash: paper.pdfHash || '' }, active || signal),
                async save(ink, overlay) {
                    // An iframe can go away before the Mac acknowledges a save.
                    // The parent still owns those bytes and must finish the write.
                    const write = pending.current = persist(ink, overlay)
                    setSaving(true)
                    try { await write }
                    finally {
                        pending.current = undefined
                        if (!signal.aborted && !editor.current) setSaving(false)
                    }
                },
                status(message) {
                    if (signal.aborted) return
                    if (typeof message === 'object') {
                        if (!detached || message.error !== 'Couldn’t load an image.') setError(message.error)
                    }
                    else if (message === 'saving') setError('')
                    setSaving(message === 'saving')
                },
            })
            if (signal.aborted) mounted.dispose()
            else editor.current = mounted
            timing?.finish(signal.aborted ? 'cancelled' : mounted.complete ? 'ready' : 'deferred', stage)
        } catch (reason) {
            sent?.finish('savedBeforeError', 'refresh')
            timing?.finish(signal.aborted ? 'cancelled' : 'failed', stage)
            if (!signal.aborted) setError(explain(reason))
        } finally {
            if (!signal.aborted) setLoading(false)
        }
    }
    useEffect(() => {
        void show(undefined, { timing: opening })
        return () => { dispose(); pdf.close() }
    }, [])

    // The desktop may finish Check sync while the user is already drawing.
    // An editable page can only gain a receipt for the same base and version.
    // Never swap out its canvas, even when another writer has arrived.
    useEffect(() => {
        if (!data || loading || leaving || saving || unsaved || error || pickupChanged) return
        const indexing = data.state === 'indexing'
        if (!indexing && data.state !== 'waiting' && !(data.state === 'draft' && !data.canSend)) return
        const { signal } = current.current!
        const controller = new AbortController()
        const address = { profile, doc: doc.id, page }
        let retries = 0, checking = false
        let timer = window.setTimeout(check, 1500)
        async function check() {
            if (checking || signal.aborted || controller.signal.aborted) return
            window.clearTimeout(timer)
            checking = true
            try {
                const next = await call<Required<Pick<Paper, 'version' | 'base' | 'indexed' | 'canSend' | 'state'>>>(
                    indexing ? 'page' : 'pickup', address, controller.signal)
                if (signal.aborted || controller.signal.aborted) return
                if (indexing && next.state !== 'indexing') return void show(page)
                if (!indexing && (next.indexed || next.canSend && next.state === 'draft') && data) {
                    if (next.version !== version.current || next.base !== data.base ||
                        !(next.state === 'received' || next.state === 'draft')) return setPickupChanged(true)
                    const state = next.state
                    setData(prev => prev !== data ? prev :
                        { ...prev, state, indexed: next.indexed, canSend: next.canSend })
                    return
                }
            } catch {
                // A brief lock while reMarkable swaps files can clear on the next check.
            } finally { checking = false }
            if (!signal.aborted && !controller.signal.aborted && retries++ < 6)
                timer = window.setTimeout(check, Math.min(20000, 1500 * 2 ** retries))
        }
        const resume = () => { retries = 0; void check() }
        const mounted = editor.current
        mounted?.onReturn(resume)
        window.addEventListener('focus', resume)
        return () => {
            controller.abort()
            window.clearTimeout(timer)
            mounted?.onReturn()
            window.removeEventListener('focus', resume)
        }
    }, [data, page, profile, doc.id, loading, leaving, saving, unsaved, error, pickupChanged])

    useEffect(() => {
        if (!saving && !unsaved) return
        const warn = (event: BeforeUnloadEvent) => {
            event.preventDefault()
            event.returnValue = true
        }
        window.addEventListener('beforeunload', warn)
        return () => window.removeEventListener('beforeunload', warn)
    }, [saving, unsaved])

    async function finish(next: (timing?: Timing) => void | Promise<void>, kind?: 'macOpen' | 'macSend') {
        if (leaving || unsaved) return
        const timing = kind && startTiming(kind)
        let stage: TimingStage = 'localQueue'
        setLeaving(true)
        try {
            await editor.current?.flush()
            await pending.current
            timing?.end(stage)
            stage = kind === 'macSend' ? 'sendDraft' : 'openEditor'
            await next(timing)
        } catch (reason) {
            timing?.finish('failed', stage)
            setError(explain(reason))
        }
        finally { setLeaving(false) }
    }
    function ask(action: typeof mode) {
        setMode(action)
        confirm.current?.showModal()
    }
    function navigate(id?: string) {
        void finish(timing => { void show(id, { timing }) }, 'macOpen')
    }
    function apply() {
        confirm.current?.close()
        if (mode === 'reload') return void show(page)
        void finish(async timing => {
            if (!data || data.state === 'detached' || !editor.current || (mode === 'send' && !editor.current.editable))
                return timing?.finish('cancelled', 'sendDraft')
            if (mode !== 'send' && !canResolve) return
            const confirm = mode === 'send' && manageApp ? 'send-and-open' : confirmations[mode]
            setSending(mode === 'send')
            try {
                const result = await call<{ opened?: boolean }>(mode, { ...selected, base: data.base, version: version.current, confirm })
                timing?.end('sendDraft')
                void show(page, { needsOpen: mode === 'send' && !result.opened, sent: timing })
            } finally { setSending(false) }
        }, mode === 'send' ? 'macSend' : undefined)
    }
    const busy = leaving || !!unsaved || (saving && !editor.current)
    return <main className="mac-reader wf-notebook">
        <header className="mac-toolbar">
            <button aria-label="Back to library" onClick={() => finish(() => { dispose(); close() })} disabled={busy}><ArrowLeft size={19} /></button>
            <h1 title={doc.name}>{doc.name}</h1>
            <div className="mac-pagination">
                <button aria-label="Previous page" disabled={busy || loading || index <= 0}
                    onClick={() => navigate(pages[index - 1])}><ChevronLeft size={17} /></button>
                {pages.length > 0 && <select aria-label="Page" disabled={busy || loading} value={page}
                    onChange={e => navigate(e.target.value)}>
                    {!page && <option disabled value="">Select a page</option>}
                    {pages.map((id, i) => <option value={id} key={id}>{i + 1} of {pages.length}</option>)}
                </select>}
                <button aria-label="Next page" disabled={busy || loading || index < 0 || index >= pages.length - 1}
                    onClick={() => navigate(pages[index + 1])}><ChevronRight size={17} /></button>
            </div>
            <span className="mac-badge" role="status">
                {sending ? 'Sending…' : loading ? 'Opening…' : unsaved ? 'Not saved' : saving ? 'Saving…' : readOnly ? 'Read only' : data && labels[data.state]}
            </span>
            <button aria-label="Refresh page" title="Refresh page" onClick={() => navigate(pages.length ? page : undefined)} disabled={busy || loading}>
                <RefreshCw size={17} />
            </button>
            {!unsaved && data && (data.state === 'draft' || (!loading && !editor.current && !local && data.ink)) &&
                <button aria-label={data.state === 'draft' ? 'Download draft' : 'Download drawing'} title="Download drawing (.rm)"
                    disabled={leaving || saving || loading} onClick={() => {
                        if (drawing.current) downloadBytes(drawing.current, page + '.rm')
                    }}><Download size={17} /></button>}
            {!readOnly && !unsaved && data?.state === 'draft' && <button className="mac-primary" disabled={saving || leaving || loading || !data.canSend || !editor.current?.editable}
                onClick={() => ask('send')}>Send page</button>}
        </header>
        {update && <p className="mac-notice">This tab is running an older version. Let your draft save, then open it in the new Try Weft tab.</p>}
        {error && <p className="mac-notice" role="alert">{error}</p>}
        {unsaved && <div className="mac-notice">
            Keep the recovery file for editable shapes and native ink before reloading.
            <button className="mac-link" onClick={() => {
                const bytes = new TextEncoder().encode(JSON.stringify({ format: 'weft-mac-recovery/1', ...unsaved }))
                downloadBytes(bytes, page + '.weft-draft.json', 'application/json')
            }}>Download recovery file</button>
            <button className="mac-link" onClick={() => downloadBytes(decode(unsaved.ink), page + '.rm')}>Download unsaved drawing</button>
            <button className="mac-link" disabled={leaving || saving} onClick={() => ask('reload')}>Reload saved page</button>
        </div>}
        {review && <div className="mac-notice" role="alert">
            Keep reMarkable closed. The page changed during handoff. Review the saved copies in
            {' '}<code>~/Library/Application Support/Weft/Mac/</code>.
        </div>}
        {data?.state === 'detached' && <div className="mac-notice" role="alert">
            <strong>Unsent Mac draft</strong> · Read only. The desktop page is unavailable.
            Photos and backgrounds are hidden. Download the page in reMarkable, then refresh.
            {' '}<button className="mac-link" onClick={() => downloadBytes(decode(data.ink), page + '.rm')}>Download draft</button>
        </div>}
        {comparison && <div className="mac-notice">
            <strong>{local ? data?.unsent ? 'Unsent Mac draft' : 'Saved Mac draft' : 'Desktop copy'}</strong>
            {' · Read only. '}
            {comparison.canCopy && !readOnly && conflict
                ? local ? 'View the desktop copy to combine the drawings. ' : 'You can copy ' + additions + ' onto this page in a new draft. '
                : comparison.reason + ' '}
            {local && !comparison.bound && 'Unverified photos and page backgrounds are hidden. '}
            {comparison.local !== undefined && comparison.desktop !== undefined &&
                <span>{comparison.local} {comparison.local === 1 ? 'stroke' : 'strokes'} only in the draft, {comparison.desktop} only on desktop. </span>}
            {comparison.shapes > 0 && <span>{comparison.shapes} local {comparison.shapes === 1 ? 'shape' : 'shapes'}. </span>}
            <button className="mac-link" disabled={busy || loading}
                onClick={() => finish(timing => show(page, { view: local ? 'desktop' : 'local', timing }), 'macOpen')}>
                {local ? 'View desktop copy' : 'View Mac draft'}
            </button>
            <button className="mac-link" onClick={() => downloadBytes(decode(data!.other!), page + '.rm')}>Download draft</button>
            {!readOnly && conflict && !local && <>
                {comparison.canCopy && <button className="mac-link" disabled={leaving || !canResolve} onClick={() => ask('copy')}>Copy draft strokes</button>}
                <button className="mac-link" disabled={leaving || !canResolve} onClick={() => ask('archive')}>Keep desktop copy</button>
            </>}
            {!readOnly && conflict && !local && !loading && !error && !comparison.desktopReady &&
                <span> Review the full, synced desktop page before archiving the draft.</span>}
        </div>}
        {data?.merged && data.state === 'draft' &&
            <p className="mac-notice">This draft includes the desktop edits. Review the combined drawing before sending.</p>}
        {!local && data?.missingAssets &&
            <p className="mac-notice">Read only. A photo could not be verified. Run Check sync in reMarkable and refresh.</p>}
        {!local && data?.ambiguousTemplate && <p className="mac-notice">The page background is still updating. Run Check sync in reMarkable and refresh.</p>}
        {!readOnly && data && !data.missingAssets && !data.ambiguousTemplate && !data.canSend &&
            (data.state === 'original' || data.state === 'draft') && doc.kind !== 'epub' &&
            <p className="mac-notice">Weft can’t verify this page against reMarkable’s index yet. Close the notebook in reMarkable, run <b>Check sync</b>, then choose <b>Refresh page</b> here.</p>}
        {data?.state === 'indexing' && <p className="mac-notice">
            reMarkable is updating this page. You can read it now. If it stays read-only, choose <b>Refresh page</b>.
        </p>}
        {pickupChanged && <p className="mac-notice">The desktop page changed. Choose <b>Refresh page</b> to review the latest drawing.</p>}
        {!pickupChanged && data?.state === 'waiting' && <p className="mac-notice">
            Page sent to the desktop library. {needsOpen ? 'Open reMarkable and choose' : 'In reMarkable, choose'} <b>Settings → Cloud → Check sync</b> to update your tablet.
        </p>}
        {data?.state === 'received' && <p className="mac-notice">The desktop app has this drawing. Check the tablet to confirm delivery.</p>}
        {!local && data?.template && !/^blank$/i.test(data.template) && <p className="mac-notice">Paper template “{data.template}” isn’t shown in this view.</p>}
        <div className="mac-canvas" ref={host} inert={leaving || loading || !!unsaved}></div>
        <dialog className="mac-panel" ref={confirm} aria-labelledby="confirm-title">
            <h2 id="confirm-title">{mode === 'reload' ? 'Reload the saved page?' : mode === 'send' ? 'Send page ' + (index + 1) + ' to reMarkable?' : mode === 'copy' ? 'Copy the extra strokes?' : 'Keep the desktop copy?'}</h2>
            {mode === 'reload' ? <p>This will discard unsaved changes in this tab. Files you downloaded stay on your Mac. Only the recovery file keeps the editable shapes.</p> : mode === 'send' ? <>
                <p>Weft will update the drawing in <b>{doc.name}</b> and keep a backup on your Mac.</p>
                <label className="mac-quit"><input type="checkbox" checked={manageApp} onChange={event => setManageApp(event.target.checked)} />
                    Quit reMarkable and reopen it for me</label>
                {!manageApp && <p>Quit reMarkable with <b>⌘Q</b> before sending. Open it again afterwards.</p>}
                <p>In reMarkable, choose <b>Settings → Cloud → Check sync</b> to update your tablet.</p>
            </> : mode === 'copy' ? <p>Weft will copy {additions} onto this page in a new draft. Check the result before sending it.
                The earlier draft stays on your Mac. The page in reMarkable stays unchanged until you choose <b>Send page</b>.</p> :
                <p>{!data?.ink && 'The desktop page has no native drawing. '}
                Weft will archive your earlier draft locally. The page in reMarkable stays as it is.</p>}
            <div className="mac-actions">
                <button className="mac-light" onClick={() => confirm.current?.close()}>Cancel</button>
                <button className="mac-primary" disabled={(mode === 'archive' || mode === 'copy') && !canResolve} onClick={apply}>
                    {mode === 'reload' ? 'Discard my changes' : mode === 'send' ? (manageApp ? 'Send and open reMarkable' : 'Send page') : mode === 'copy' ? 'Create local draft' : 'Archive draft'}
                </button>
            </div>
        </dialog>
    </main>
}
