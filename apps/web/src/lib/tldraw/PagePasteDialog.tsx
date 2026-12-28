import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { useValue } from 'tldraw'
import type { StudioController } from './controller'
import type { PageChoice } from './native-page-paste'
import type { PageOption } from './native-page-file'

const control: CSSProperties = {
    color: 'inherit', borderRadius: 6, border: '1px solid var(--gray-3)',
    background: 'var(--gray-1)', padding: '7px 12px', cursor: 'pointer', font: 'inherit',
}

function summary(page: PageOption) {
    return [
        page.strokes && (page.strokes === 1 ? '1 stroke' : page.strokes + ' strokes'),
        page.photos && (page.photos === 1 ? '1 photo' : page.photos + ' photos'),
        page.text && 'Typed text',
    ].filter(Boolean).join(' · ')
}

function PagePicker({ pages, finish }: PageChoice) {
    const dialog = useRef<HTMLDialogElement>(null)
    const [index, select] = useState(0)
    const [reveal, setReveal] = useState(false)
    const page = pages[index]!
    const empty = !page.strokes && !page.photos && !page.text
    const disabled = empty || (page.hidden && !reveal)
    useEffect(() => {
        const node = dialog.current!
        node.showModal()
        return () => node.close()
    }, [])
    return <dialog ref={dialog} aria-label="Paste a page" onCancel={() => finish()}
        onKeyDown={event => event.stopPropagation()}
        style={{ pointerEvents: 'auto', width: 'min(396px, calc(100% - 24px))', maxHeight: '90dvh',
            padding: 20, margin: 'auto', borderRadius: 12, border: '1px solid var(--gray-3)',
            background: 'var(--gray-1)', color: 'var(--gray-b)', font: '14px/1.5 system-ui, sans-serif' }}>
        <div style={{ display: 'grid', gap: 12 }}>
            <strong style={{ fontSize: 17 }}>Paste a page</strong>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', fontSize: 13 }}>
                {pages.length > 1 && <select aria-label="Page to paste" value={index} style={{ ...control, maxWidth: '100%' }}
                    onChange={event => { select(Number(event.target.value)); setReveal(false) }}>
                    {pages.map((option, i) => <option key={i} value={i}>
                        Page {i + 1} of {pages.length}{option.unavailable ? ' · Unavailable'
                            : !option.strokes && !option.photos && !option.text && ' · Empty'}
                    </option>)}
                </select>}
                <span aria-live="polite">{!empty && summary(page)}</span>
            </div>
            {empty && <span>{page.unavailable ?? 'This page has no marks or text to paste.'}</span>}
            {page.text && <span>Typed text becomes an editable text box. It may wrap differently and appears as ink on the tablet. Your text column stays intact.</span>}
            {page.textNotice && <span>{page.textNotice}</span>}
            {page.anchored && <span>Marks keep their positions as separate objects and won’t follow edits to the text.</span>}
            {page.nested && !page.anchored && <span>Marks in nested groups become separate objects.</span>}
            {page.layers > 1 && <span>All {page.layers} layers will be combined on the active layer.</span>}
            {page.template && <span>The original paper template stays in the file.</span>}
            {page.hidden && <label style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
                <input type="checkbox" checked={reveal} onChange={event => setReveal(event.target.checked)} />
                Include hidden marks and make them visible
            </label>}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                <button type="button" style={control} onClick={() => finish()}>Cancel</button>
                <button type="button" disabled={disabled} onClick={() => finish(index)}
                    style={{ ...control, background: 'var(--blue)', borderColor: 'transparent', color: 'var(--gray-0)',
                        opacity: disabled ? 0.5 : 1, cursor: disabled ? 'default' : 'pointer' }}>Paste page</button>
            </div>
        </div>
    </dialog>
}

export function PagePasteDialog({ controller }: { controller: StudioController }) {
    const choice = useValue('page to paste', () => controller.pageChoice.get(), [controller])
    return choice ? <PagePicker {...choice} /> : null
}
