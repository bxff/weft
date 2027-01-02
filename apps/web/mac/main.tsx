import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ArrowLeft, ChevronRight, CircleHelp, FileText, Folder, Notebook, RefreshCw, Search, X } from 'lucide-react'
import { call, explain, type Item } from './api'
import { Reader } from './reader'
import { openTimingHistory, type TimingHistory } from '../src/lib/local-timing'
import { startTiming, type Timing } from '../../../packages/sync-engine/src/local-timing'
import { MacTimings } from './timings'
import './mac.css'

const date = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
const icon = { notebook: Notebook, folder: Folder, pdf: FileText, epub: FileText }
const kind = { notebook: 'Notebook', folder: 'Folder', pdf: 'PDF', epub: 'EPUB' }

function Help() {
    const dialog = useRef<HTMLDialogElement>(null)
    return <>
        <button className="mac-link" onClick={() => dialog.current?.showModal()}><CircleHelp size={17} />How to sync</button>
        <dialog className="mac-panel" ref={dialog} aria-labelledby="mac-help">
            <h2 id="mac-help">Sync with reMarkable</h2>
            <p>Weft reads the files that the reMarkable desktop app downloads to this Mac.</p>
            <ol>
                <li>In reMarkable, close the notebook and choose <b>Settings → Cloud → Check sync</b>.</li>
                <li>In Weft, click <b>Refresh</b>. Open a note to read it or start a local draft.</li>
                <li>In Weft, choose <b>Send page</b> and confirm. Weft can quit and reopen reMarkable for you.</li>
                <li>In reMarkable, run <b>Check sync</b> again. Check the page on the tablet to confirm delivery.</li>
            </ol>
            <p>Cloud eligibility and delivery depend on reMarkable. Weft can check only the copy on this Mac.</p>
            <div className="mac-actions"><button className="mac-primary" onClick={() => dialog.current?.close()}>Done</button></div>
        </dialog>
    </>
}

function Library() {
    const [update, setUpdate] = useState(false)
    const [profiles, setProfiles] = useState<string[]>([])
    const [profile, setProfile] = useState('')
    const [readOnly, setReadOnly] = useState(false)
    const [items, setItems] = useState<Item[]>([])
    const [folder, setFolder] = useState('')
    const [query, setQuery] = useState('')
    const [doc, setDoc] = useState<{ item: Item; opening: Timing }>()
    const timings = useRef<TimingHistory | undefined>(undefined)
    const [busy, setBusy] = useState(true)
    const [error, setError] = useState('')
    const scroll = useRef(0)
    const firstLibrary = useRef(true)
    const generation = useRef(0)

    async function refresh(preferred = profile, background = false) {
        const request = ++generation.current
        if (!background) setBusy(true)
        try {
            const { ids, readOnly } = await call<{ ids: string[]; readOnly: boolean }>('profiles')
            // Auto-open a sole library only at first discovery. If the desktop
            // account changes, leave the new one closed until explicitly chosen.
            const selected = ids.includes(preferred) ? preferred : ids.length === 1 && firstLibrary.current ? ids[0]! : ''
            const entries = selected ? await call<Item[]>('library', { profile: selected }) : []
            if (generation.current !== request) return
            // A launch without access to the local companion cannot open
            // the viewer. Only the library origin keeps timing history.
            if (!timings.current) {
                try { timings.current = openTimingHistory() } catch { /* Optional. */ }
            }
            setError('')
            if (ids.length) firstLibrary.current = false
            if (!selected) setQuery('')
            setProfiles(ids)
            setReadOnly(readOnly)
            setProfile(selected)
            setFolder(current => entries.some(item => item.id === current && item.kind === 'folder') ? current : '')
            setItems(entries)
        } catch (reason) {
            if (generation.current !== request) return
            setItems([])
            setError(explain(reason))
        } finally {
            if (!background) setBusy(false)
        }
    }
    useEffect(() => {
        void refresh()
        return () => timings.current?.close()
    }, [])
    useEffect(() => {
        // A shortcut update leaves existing tabs and unsaved drawings alone.
        const check = () => { void call<boolean>('updated').then(setUpdate, () => {}) }
        check()
        window.addEventListener('focus', check)
        return () => window.removeEventListener('focus', check)
    }, [])
    useEffect(() => {
        // Coming back from Check sync should surface a move or download.
        // Keep the list in place and leave any open editor alone.
        if (doc || busy) return
        const resume = () => { void refresh(profile, true) }
        window.addEventListener('focus', resume)
        return () => {
            window.removeEventListener('focus', resume)
        }
    }, [doc, busy, profile])
    useEffect(() => {
        if (!doc) window.scrollTo(0, scroll.current)
    }, [doc])
    if (doc) return <Reader profile={profile} doc={doc.item} opening={doc.opening} timings={timings.current}
        readOnly={readOnly} update={update} close={() => setDoc(undefined)} />

    const current = items.find(row => row.id === folder)
    const needle = query.trim().toLocaleLowerCase()
    const rows = items.filter(row => needle ? row.name.toLocaleLowerCase().includes(needle) : row.parent === folder)
        .sort((a, b) => Number(b.kind === 'folder') - Number(a.kind === 'folder') ||
            (a.kind === 'folder' ? 0 : b.modified - a.modified) || a.name.localeCompare(b.name))
    function go(id: string) {
        setQuery('')
        setFolder(id)
        window.scrollTo(0, 0)
    }

    return <main className="mac-library">
        <header className="mac-head">
            <span className="mac-device">
                <span>Try</span> <img width="29" height="29" alt="Weft" src="/icons/weft-192.png" /> <span>for macOS</span>{readOnly ? ' · Read only' : ''}
            </span>
            <Help />
            <button className="mac-light" disabled={busy} onClick={() => refresh()}><RefreshCw size={16} />Refresh</button>
            {!error && timings.current && <MacTimings history={timings.current} />}
        </header>
        {update && <p className="mac-notice">This tab is running an older version. Open your notebook in the new Try Weft tab.</p>}
        <section className="mac-heading">
            {current && <button aria-label="Back to parent folder" onClick={() => go(current.parent)}><ArrowLeft /></button>}
            <h1>{current?.name || 'Library'}</h1>
            {profile && <label className="mac-search">
                <Search size={17} /><input placeholder="Search library" aria-label="Search library" value={query}
                    onChange={e => setQuery(e.target.value)} />
                {query && <button aria-label="Clear search" onClick={() => setQuery('')}><X size={16} /></button>}
            </label>}
        </section>
        {(profiles.length > 1 || (profiles.length === 1 && !profile)) && <select className="mac-profiles" value={profile} aria-label="Library on this Mac" disabled={busy}
            onChange={e => { go(''); void refresh(e.target.value) }}>
            <option value="">Choose a library</option>
            {profiles.map((id, i) => <option key={id} value={id}>Library {i + 1}</option>)}
        </select>}
        {error ? <p role="alert">{error}</p> : busy ? <p role="status">Reading the Mac library…</p> :
            !profiles.length ? <div className="mac-start">
                <h2>Bring your notebooks into Weft</h2>
                <p>Open the reMarkable desktop app on this Mac. Sign in, then choose <b>Settings → Cloud → Check sync</b>. Once your notes appear there, click <b>Refresh</b> above.</p>
                <p>Nothing needs to be installed on your tablet.</p>
            </div> : !profile ? <p>Choose one of the desktop libraries above.</p> : !rows.length ?
            <p>{needle ? 'No matching files.' : 'This folder has no downloaded notes.'}</p> :
            <ul className="mac-list">
                {rows.map(item => {
                    const Icon = icon[item.kind]
                    return <li key={item.id}>
                        <button onClick={() => {
                            if (item.kind === 'folder') return go(item.id)
                            ++generation.current
                            scroll.current = window.scrollY
                            setDoc({ item, opening: startTiming('macOpen') })
                        }}>
                            <Icon aria-hidden size={21} strokeWidth={1.6} />
                            <span>{item.name}</span>
                            <small>{kind[item.kind]}</small>
                            <time>{item.modified > 0 ? date.format(item.modified) : ''}</time>
                            <ChevronRight size={16} aria-hidden />
                        </button>
                    </li>
                })}
            </ul>}
        {!busy && profile && !!rows.length && <footer>{rows.length} {rows.length === 1 ? 'item' : 'items'} · {readOnly ? 'Viewing only' : 'Edits stay on this Mac until you send a page.'}</footer>}
    </main>
}

createRoot(document.getElementById('mac')!).render(<Library />)
