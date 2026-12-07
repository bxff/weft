/**
 * Template picker: choose a reMarkable page template from the user's synced
 * set. Writes via PATCH /api/documents/:doc/pages/:page; the daemon applies
 * it to the device's .content on its next pull. The underlay swaps
 * immediately via the optimistic onPicked callback.
 */
import { useEffect, useState } from 'react'
import { apiBase } from '../settings'
import { announceDockOpen, watchDock } from './dock'
import { authHeaders } from '../authedAsset'
import { renderTemplateSvg } from '@weft/rm-ink'
import type { PageTemplateSource } from '../page-template'
import { DockIcon } from './DockIcon'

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
    loadTemplate,
}: {
    docId: string
    pageId: string
    current: string | null
    loadTemplate: PageTemplateSource
    onPicked: (name: string) => void
}) {
    const [open, setOpen] = useState(false)
    useEffect(() => watchDock('template', setOpen), [])
    const [templates, setTemplates] = useState<TemplateInfo[] | null>(null)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState<string | null>(null)

    const [previewName, setPreviewName] = useState<string | null>(null)
    const [preview, setPreview] = useState<{ name: string; src: string } | null>(null)
    const selectedPreview = open ? previewName ?? current ?? 'Blank' : null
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
        <>
            <button
                data-testid="template-toggle"
                className="wf-dock-item wf-editor-icon"
                aria-label="Page templates"
                aria-expanded={open}
                data-tooltip="Page templates"
                data-active={open}
                onClick={() => { if (open) setOpen(false); else announceDockOpen('template') }}
            >
                <DockIcon icon="template" />
            </button>
            {open && (
                <div data-testid="template-panel" className="wf-panel">
                    <div className="wf-panel-head">Page templates</div>
                    <figure className="wf-template-preview" aria-live="off">
                        <div className={templates?.find(t => t.name === selectedPreview)?.orientation === 'landscape' ? 'wf-template-landscape' : undefined}>
                            {preview && preview.name === selectedPreview && <img src={preview.src} alt="" />}
                        </div>
                        <figcaption>
                            <span>{templates?.find(t => t.name === selectedPreview)?.displayName ?? selectedPreview}</span>
                            <small>{selectedPreview === (current ?? 'Blank') ? 'Current template' : 'Preview'}</small>
                        </figcaption>
                    </figure>
                    <div className="wf-panel-body" onMouseLeave={() => setPreviewName(null)}
                        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setPreviewName(null) }}>
                    {error && <div style={{ color: 'var(--red)', padding: 6 }}>{error}</div>}
                    {templates === null && !error && (
                        <div style={{ color: 'var(--gray-7)', padding: 6 }}>loading…</div>
                    )}
                    {templates !== null &&
                        ['Blank', ...templates.filter((t) => t.kind === 'json').map((t) => t.name)].map(
                            (name) => {
                                const info = templates.find((t) => t.name === name)
                                const active = name === (current ?? 'Blank')
                                return (
                                    <button
                                        key={name}
                                        data-testid={`template-pick-${name}`}
                                        disabled={busy}
                                        aria-pressed={active}
                                        onMouseEnter={() => setPreviewName(name)}
                                        onFocus={() => setPreviewName(name)}
                                        onClick={() => { if (!active) void pick(name) }}
                                        className="wf-template-row"
                                    >
                                        <span>{info?.displayName ?? name}</span>
                                        {info?.orientation === 'landscape' && <small>Landscape</small>}
                                    </button>
                                )
                            },
                        )}
                    </div>
                </div>
            )}
        </>
    )
}
