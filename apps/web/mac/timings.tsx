import { useEffect, useRef, useState } from 'react'
import { downloadBytes } from '../src/lib/download'
import { timingLimit, type TimingHistory, type TimingSnapshot } from '../src/lib/local-timing'

const date = new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
})
function label(value: string) {
    return value.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/^./, c => c.toUpperCase())
}
const ms = (n: number) => n.toFixed(n < 1 ? 2 : 1) + ' ms'

export function MacTimings({ history }: { history: TimingHistory }) {
    const dialog = useRef<HTMLDialogElement>(null)
    const [snapshot, setSnapshot] = useState<TimingSnapshot>()
    const [busy, setBusy] = useState(false)
    const [failed, setFailed] = useState(false)
    const [shown, setShown] = useState(20)

    async function update(action: 'read' | 'pause' | 'download' | 'clear' = 'read') {
        if (!dialog.current?.open || busy) return
        if (action === 'clear' && !confirm('Clear local timings? Your drafts will stay unchanged.')) return
        setBusy(true)
        try {
            if (action === 'pause') await history.pause(!snapshot?.paused)
            if (action === 'clear') await history.clear()
            const next = await history.read()
            if (!dialog.current?.open) return
            setSnapshot(next)
            setFailed(false)
            if (action === 'download' && next.rows.length) {
                const json = JSON.stringify({ version: 1, unit: 'ms', rows: next.rows }, null, 2)
                downloadBytes(new Blob([json], { type: 'application/json' }), 'weft-mac-timings.json')
            }
        } catch {
            setSnapshot(undefined)
            setFailed(true)
        } finally { setBusy(false) }
    }
    useEffect(() => history.subscribe(() => { if (dialog.current?.open) void update() }), [history, busy])

    return <>
        <button className="mac-link" onClick={() => { dialog.current?.showModal(); void update() }}>Timings</button>
        <dialog className="mac-panel mac-timings" ref={dialog} aria-labelledby="mac-timings"
            onClose={() => { setSnapshot(undefined); setShown(20) }}>
            <h2 id="mac-timings">Local timings</h2>
            <p>The last {timingLimit} timings stay in this browser. No notebook names or contents are recorded.
                Send measures handoff to this Mac. Check the tablet to confirm delivery.</p>
            {failed ? <p role="status">Timing history is unavailable. You can still use the library.</p> :
                snapshot && <>
                    <p role="status">{snapshot.paused ? 'Paused' : snapshot.limited ? 'Waiting for storage' : 'Recording'}
                        {' · '}{snapshot.rows.length} of {timingLimit}</p>
                    <div className="mac-actions">
                        <button className="mac-link" disabled={busy} onClick={() => update('pause')}>
                            {snapshot.paused ? 'Resume recording' : 'Pause recording'}</button>
                        <button className="mac-link" disabled={busy || !snapshot.rows.length} onClick={() => update('download')}>Download JSON</button>
                        <button className="mac-link" disabled={busy || !snapshot.rows.length} onClick={() => update('clear')}>Clear history</button>
                    </div>
                    {snapshot.rows.slice(0, shown).map((row, i) =>
                        <details key={row.at + '-' + i}>
                            <summary>
                                <b>{ms(row.stages.reduce((sum, [, n]) => sum + n, 0))}</b>
                                {label(row.kind)} · {label(row.result)}
                                <time>{date.format(row.at)}</time>
                            </summary>
                            {row.stages.map(([name, n], j) => <div key={j}><b>{ms(n)}</b>{label(name)}</div>)}
                            {row.count !== undefined && <div>Operations · {row.count}</div>}
                        </details>)}
                    {!snapshot.rows.length && <p>No timings recorded yet.</p>}
                    {shown < snapshot.rows.length && <button className="mac-link" onClick={() => setShown(shown + 20)}>Show older timings</button>}
                </>}
            <div className="mac-actions"><button className="mac-primary" onClick={() => dialog.current?.close()}>Done</button></div>
        </dialog>
    </>
}
