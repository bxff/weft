import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { useEditor, useValue, type TLShape } from 'tldraw'
import { rasterizePaperProInk, type NativeStroke } from '@weft/rm-ink/paper-pro'
import type { DetachedPreview, StudioController } from './controller'
import { textFromNode } from './richtext-plain'

const bar: CSSProperties = {
    position: 'absolute', bottom: 76, left: '50%', transform: 'translateX(-50%)', zIndex: 9999,
    maxWidth: 'calc(100% - 24px)', width: 'max-content', pointerEvents: 'auto',
    display: 'flex', alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap',
    gap: 8, padding: 8, borderRadius: 8, color: 'var(--gray-b)', background: 'var(--gray-1)',
    border: '1px solid var(--gray-3)', font: '13px/1.45 system-ui, sans-serif',
}
const button: CSSProperties = {
    color: 'inherit', padding: '6px 12px', border: '1px solid var(--gray-3)',
    borderRadius: 5, background: 'transparent', fontWeight: 500, cursor: 'pointer',
}
const primary: CSSProperties = { ...button, background: 'var(--blue)', color: 'var(--gray-0)', borderColor: 'transparent' }

function name(shape: TLShape) {
    const text = 'richText' in shape.props && textFromNode(shape.props.richText).trim().replace(/\s+/g, ' ')
    return text ? [...text].slice(0, 36).join('') : shape.type === 'geo' ? shape.props.geo : shape.type
}

function previewBounds(preview: DetachedPreview) {
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
    for (const strokes of [preview.before, preview.after]) for (const { line } of strokes) for (const p of line.points) {
        const pad = p.width / 8
        left = Math.min(left, p.x - pad)
        top = Math.min(top, p.y - pad)
        right = Math.max(right, p.x + pad)
        bottom = Math.max(bottom, p.y + pad)
    }
    return { x: left, y: top, w: Math.max(1, right - left), h: Math.max(1, bottom - top) }
}

function InkSample({ title, strokes, bounds }: {
    title: string
    strokes: NativeStroke[]
    bounds: ReturnType<typeof previewBounds>
}) {
    const ref = useRef<HTMLCanvasElement>(null)
    useEffect(() => {
        const canvas = ref.current
        const ctx = canvas?.getContext('2d')
        if (!canvas || !ctx) return
        const scale = Math.min((canvas.width - 44) / bounds.w, (canvas.height - 44) / bounds.h)
        const { width, height } = canvas
        const pixels = rasterizePaperProInk(strokes, {
            width, height, scale,
            x: (width - bounds.w * scale) / 2 - bounds.x * scale,
            y: (height - bounds.h * scale) / 2 - bounds.y * scale,
        })
        const image = ctx.createImageData(width, height)
        image.data.set(pixels)
        ctx.putImageData(image, 0, 0)
    }, [bounds, strokes])
    return <figure style={{ flex: '1 1 230px', margin: 0 }}>
        <figcaption style={{ marginBottom: 5 }}>{title}</figcaption>
        <canvas aria-label={title} ref={ref} width={640} height={320}
            style={{ display: 'block', width: '100%', border: '1px solid var(--gray-3)', background: '#fff', borderRadius: 5 }} />
    </figure>
}

function Comparison({ preview, cancel, confirm, busy }: {
    preview: DetachedPreview; cancel(): void; confirm(): void; busy: boolean
}) {
    const dialog = useRef<HTMLDialogElement>(null)
    const bounds = useMemo(() => previewBounds(preview), [preview])
    useEffect(() => {
        const node = dialog.current!
        node.showModal()
        return () => node.close()
    }, [])
    return <dialog ref={dialog} aria-label="Re-attach preview" onCancel={cancel} onKeyDown={event => event.stopPropagation()}
        style={{ pointerEvents: 'auto', width: 'min(680px, calc(100% - 24px))', maxHeight: '90dvh', margin: 'auto',
            padding: 18, borderRadius: 10, color: 'var(--gray-b)', background: 'var(--gray-1)', border: '1px solid var(--gray-3)' }}>
        <strong>Re-attach preview</strong>
        <p style={{ margin: '6px 0 14px' }}>Re-attaching replaces the surviving pen strokes with an editable shape. It can redraw parts erased on the tablet.</p>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <InkSample title="Current ink" strokes={preview.before} bounds={bounds} />
            <InkSample title="Replacement" strokes={preview.after} bounds={bounds} />
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 16, justifyContent: 'flex-end' }}>
            <button type="button" style={button} onClick={cancel} disabled={busy}>Cancel</button>
            <button type="button" style={primary} onClick={confirm} disabled={busy}>Apply replacement</button>
        </div>
    </dialog>
}

export function DetachedActions({ controller }: { controller: StudioController }) {
    const editor = useEditor()
    // The editable original is hidden. Its actual surviving strokes remain
    // visible. Surface each decision independently, even without a selection.
    const sources = useValue('detached-on-page', () => editor.getCurrentPageShapes()
        .filter(shape => shape.meta.detached && !controller.isLayerHidden(shape.id))
        .sort((a, b) => a.y - b.y || a.x - b.x || (a.id < b.id ? -1 : 1)), [editor, controller])
    const [selected, choose] = useState('')
    const [preview, show] = useState<DetachedPreview>()
    const [busy, setBusy] = useState(false)
    const [error, warn] = useState('')
    const source = sources.find(s => s.id === selected) ?? sources[0]
    if (!source) return null
    const id = source.id
    const review = preview?.source.shapeId === id ? preview : undefined
    const act = async (action: 'preview' | 'confirm' | 'release') => {
        if (busy) return
        setBusy(true)
        warn('')
        try {
            if (action === 'preview') {
                const next = await controller.previewReattachment(id)
                if (next) show(next)
                else warn('Couldn’t preview this shape. Its ink is unchanged.')
            } else {
                const saved = action === 'release' ? await controller.releaseShape(id)
                    : review && await controller.reattachShape(review)
                show(undefined)
                if (!saved) warn('This page changed. Review the current ink before trying again.')
            }
        } catch (error) {
            show(undefined)
            warn(error instanceof RangeError ? error.message : 'Couldn’t save this change.')
        } finally {
            setBusy(false)
        }
    }
    return <div style={bar} data-testid="detached-actions" onPointerDown={event => event.stopPropagation()}>
        <span>Edited on tablet</span>
        {sources.length === 1 ? <strong style={{ maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {name(source)}
        </strong> : <select aria-label="Detached shape" style={{ maxWidth: 220 }} value={id} disabled={busy}
            onChange={event => { choose(event.target.value); warn(''); show(undefined) }}>
            {sources.map((s, i) => <option key={s.id} value={s.id}>{i + 1}. {name(s)}</option>)}
        </select>}
        <button type="button" style={primary} disabled={busy} onClick={() => void act('preview')}>Re-attach</button>
        <button type="button" style={button} disabled={busy} onClick={() => void act('release')}>Keep as ink</button>
        {error && <span role="alert">{error}</span>}
        {review && <Comparison preview={review} busy={busy} cancel={() => show(undefined)} confirm={() => void act('confirm')} />}
    </div>
}
