import { useEffect, useRef, useState } from 'react'
import {
    TldrawUiButton, TldrawUiButtonLabel, TldrawUiDialogBody, TldrawUiDialogCloseButton,
    TldrawUiDialogHeader, TldrawUiDialogTitle,
} from 'tldraw'
import { RmDocument } from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink'
import type { NotebookPage, StudioController } from './controller'

type Props = { controller: StudioController; notebook: NotebookPage; template?: string | undefined }

async function paint({ controller, notebook, template }: Props, canvas: HTMLCanvasElement, signal: AbortSignal) {
    // Use the same save barrier and binary page as File > Download. Never
    // derive the proof from live SVGs, selected shapes or a cached cover.
    const bytes = await controller.exportRmBytes()
    signal.throwIfAborted()
    if (!bytes || !notebook.current()) throw Error('Page unavailable')
    const doc = RmDocument.parse(bytes, { strictFraming: true })
    const geo = controller.getPageGeometry()
    const { paper, journal, templates } = notebook
    const notes = new Set<string>()
    if (journal.source?.fileIndex != null && !paper) notes.add('The PDF background is unavailable.')
    if (!paper && !template && templates?.current && templates.current !== 'Blank') notes.add('The page template is unavailable.')
    const { renderPaperProPreview } = await import('../cover-render')
    signal.throwIfAborted()
    await renderPaperProPreview(doc, {
        canvas, width: geo.w / RM_SCALE, height: geo.h / RM_SCALE, paper, template, notes,
    }, async name => {
        signal.throwIfAborted()
        if (!notebook.current() || !/^[a-z0-9_-]{1,128}\.(png|jpe?g)$/i.test(name)) return
        return notebook.asset(name, signal)
    }, signal)
    if (!notebook.current()) throw Error('Page changed')
    return [...notes].join(' ')
}

export function PaperProPreview({ controller, notebook, template, textNotice }: Props & { textNotice: string }) {
    const ref = useRef<HTMLCanvasElement>(null)
    const [zoom, setZoom] = useState(false)
    const [result, setResult] = useState<{ notes: string } | 'failed'>()
    useEffect(() => {
        const canvas = ref.current!
        const request = new AbortController()
        const { signal } = request
        void paint({ controller, notebook, template }, canvas, signal).then(notes => {
            if (!signal.aborted) setResult({ notes })
        }, () => {
            if (!signal.aborted) setResult('failed')
        })
        return () => { request.abort(); canvas.width = 0 }
    }, [controller, notebook, template])
    const ready = result && result !== 'failed'
    return <>
        <TldrawUiDialogHeader>
            <TldrawUiDialogTitle>Paper Pro preview</TldrawUiDialogTitle>
            {ready && <TldrawUiButton type="normal" onClick={() => setZoom(!zoom)}>
                <TldrawUiButtonLabel>{zoom ? 'Fit width' : 'Actual pixels'}</TldrawUiButtonLabel>
            </TldrawUiButton>}
            <TldrawUiDialogCloseButton />
        </TldrawUiDialogHeader>
        <div role="status" style={{ padding: '4px 16px 12px', lineHeight: 1.5, maxWidth: 'min(86vw, 760px)' }}>
            {!result ? 'Preparing the saved page…' : result === 'failed' ?
                'Couldn’t preview this page. Check that your changes have saved and try again.' :
                <>Local model of the saved page. Color, ink and text can differ on the tablet.
                    {textNotice && <> {textNotice}</>}
                    {result.notes && <strong> {result.notes}</strong>}
                </>}
        </div>
        <TldrawUiDialogBody style={{ width: 'min(86vw, 760px)', maxWidth: '100%', overflow: 'auto', padding: 0 }}>
            <canvas ref={ref} role="img" aria-label="Saved Paper Pro page" style={{
                display: ready ? 'block' : 'none', maxWidth: 'none', width: zoom ? 'auto' : '100%', height: 'auto',
            }} />
        </TldrawUiDialogBody>
    </>
}
