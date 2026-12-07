/**
 * Template picker: choose a reMarkable page template from the user's synced
 * set. Writes via PATCH /api/documents/:doc/pages/:page; the daemon applies
 * it to the device's .content on its next pull. The underlay swaps
 * immediately via the optimistic onPicked callback.
 */
import { useEffect, useState } from 'react'
import { TldrawUiButton, TldrawUiButtonIcon, TldrawUiButtonLabel, TldrawUiInput } from 'tldraw'
import { apiBase } from '../settings'
import { NotebookPanel, useNotebookPanel } from './NotebookPanel'
import { authHeaders } from '../authedAsset'
import { renderTemplateSvg } from '@weft/rm-ink'
import type { PageTemplateSource } from '../page-template'

interface TemplateInfo {
    name: string
    kind: 'json' | 'image'
    displayName: string
    orientation: string | null
    categories: string[]
}

export function TemplatePanel({
    docId,
    pageId,
    current,
    onPicked,
    onPreview,
    loadTemplate,
}: {
    docId: string
    pageId: string
    current: string | null
    loadTemplate: PageTemplateSource
    onPicked: (name: string) => void
    onPreview: (name: string | null) => void
}) {
    const [open, setOpen] = useNotebookPanel('template')
    const [templates, setTemplates] = useState<TemplateInfo[] | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)
    const [query, setQuery] = useState('')

    const [previewName, setPreviewName] = useState<string | null>(null)
    const [preview, setPreview] = useState<{ name: string; src: string } | null>(null)
    const [settledName, setSettledName] = useState<string | null>(null)
    const applied = current ?? 'Blank'
    const candidate = open && previewName !== applied ? previewName : null
    const livePreview = candidate === settledName ? candidate : null
    const selectedPreview = open ? livePreview ?? applied : null
    const previewInfo = templates?.find(template => template.name === selectedPreview)
    const options = templates === null ? null : [
        { name: 'Blank', displayName: 'Blank', orientation: null },
        ...templates.filter(template => template.kind === 'json' && template.name !== 'Blank'),
    ].filter(template => `${template.displayName} ${template.orientation ?? ''}`
        .toLowerCase().includes(query.trim().toLowerCase()))

    useEffect(() => {
        if (open) return
        setQuery('')
        setPreviewName(null)
    }, [open])
    useEffect(() => {
        if (!candidate) return
        // Ignore options the pointer is only passing over.
        const timer = setTimeout(() => setSettledName(candidate), 120)
        return () => {
            clearTimeout(timer)
            setSettledName(null)
        }
    }, [candidate])
    useEffect(() => {
        if (!livePreview) return
        onPreview(livePreview)
        return () => onPreview(null)
    }, [livePreview, onPreview])

    useEffect(() => {
        if (!selectedPreview || selectedPreview === 'Blank') return
        const read = loadTemplate(selectedPreview)
        let active = true
        void read.promise.then(template => {
            if (!active || !template) return
            try {
                const src = 'url' in template ? template.url : `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
                    renderTemplateSvg(template.dsl, { width: 1404, height: 1872 }),
                )}`
                setPreview({ name: selectedPreview, src })
            } catch {
                // The template can still be applied when its preview is unavailable.
            }
        })
        return () => { active = false; read.release(); setPreview(null) }
    }, [loadTemplate, selectedPreview])

    useEffect(() => {
        if (!open || templates !== null) return
        setError(null)
        let cancelled = false
        void (async () => {
            try {
                const r = await fetch(`${apiBase()}/api/templates`, {
                    headers: await authHeaders(),
                })
                if (!r.ok) throw new Error(`templates ${r.status}`)
                const body = (await r.json()) as { templates: TemplateInfo[] }
                if (!cancelled) setTemplates(body.templates)
            } catch (e) {
                if (!cancelled) setError(String(e))
            }
        })()
        return () => {
            cancelled = true
        }
    }, [open, templates])

    const pick = async (name: string) => {
        setBusy(true)
        setError(null)
        try {
            const r = await fetch(`${apiBase()}/api/documents/${docId}/pages/${pageId}`, {
                method: 'PATCH',
                headers: {
                    ...(await authHeaders()),
                    'content-type': 'application/json',
                },
                body: JSON.stringify({ template: name }),
            })
            if (!r.ok) throw new Error(`set template ${r.status}`)
            onPicked(name)
            setOpen(false)
        } catch (e) {
            setError(String(e))
        } finally {
            setBusy(false)
        }
    }

    return (
        <NotebookPanel id="template" title="Page templates">
            <div className="wf-template-search">
                <TldrawUiInput aria-label="Search templates" placeholder="Search templates…" iconLeft="search"
                    value={query} onValueChange={value => { setQuery(value); setPreviewName(null) }}
                    onCancel={() => setOpen(false)} />
            </div>
            <div className="wf-template-picker">
                <div className="wf-template-options" onPointerLeave={() => setPreviewName(null)}
                    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setPreviewName(null) }}>
                    {error && <div className="wf-dock-message" role="alert">{error}</div>}
                    {options === null && !error && <div className="wf-dock-message" role="status">Loading templates…</div>}
                    {options?.length === 0 && <div className="wf-dock-message" role="status">No matching templates</div>}
                    {options?.map(({ name, displayName, orientation }) => {
                        const active = name === applied
                        return (
                            <TldrawUiButton type="menu" key={name} data-testid={`template-pick-${name}`}
                                disabled={busy} aria-pressed={active}
                                aria-label={orientation === 'landscape' ? `${displayName}, Landscape` : displayName}
                                onPointerEnter={event => { if (event.pointerType !== 'touch') setPreviewName(name) }}
                                onFocus={event => { if (event.currentTarget.matches(':focus-visible')) setPreviewName(name) }}
                                onClick={() => { if (!active) void pick(name) }}>
                                <TldrawUiButtonIcon icon={active ? 'check' : 'none'} small />
                                <TldrawUiButtonLabel>{displayName}</TldrawUiButtonLabel>
                                {orientation === 'landscape' && <small>Landscape</small>}
                            </TldrawUiButton>
                        )
                    })}
                </div>
                <figure className="wf-template-preview" aria-live="off">
                    <div className={previewInfo?.orientation === 'landscape' ? 'wf-template-landscape' : undefined}>
                        {preview && preview.name === selectedPreview && <img src={preview.src} alt="" />}
                    </div>
                    <figcaption>
                        <span>{previewInfo?.displayName ?? selectedPreview}</span>
                        <small>{previewInfo?.orientation === 'landscape'
                            ? 'Landscape'
                            : selectedPreview === (current ?? 'Blank') ? 'Current template' : 'Preview'}</small>
                    </figcaption>
                </figure>
            </div>
        </NotebookPanel>
    )
}
