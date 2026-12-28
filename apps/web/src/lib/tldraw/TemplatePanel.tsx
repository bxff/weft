import { useEffect, useMemo, useState } from 'react'
import { TldrawUiButton, TldrawUiButtonIcon, TldrawUiButtonLabel, TldrawUiInput } from 'tldraw'
import { renderTemplateSvg, RM_SCALE, type RmTemplate } from '@weft/rm-ink'
import { NotebookPanel, useNotebookPanel } from './NotebookPanel'
import type { NotebookPage, PageGeometry } from './controller'

type Source = NonNullable<NotebookPage['templates']>
type Sheet = { name: string; displayName: string; landscape?: boolean; url?: string; dsl?: RmTemplate }
const blank: Sheet = { name: 'Blank', displayName: 'Blank' }

function sheets(bytes?: Uint8Array) {
    const options = [blank]
    if (!bytes) return options
    const files = JSON.parse(new TextDecoder().decode(bytes))
    for (const [name, file] of Object.entries(files)) {
        if (!name || name === 'Blank' || !Array.isArray(file) || typeof file[2] !== 'string') continue
        const [, kind, data] = file
        try {
            // Never insert a tablet SVG into the DOM or accept a URL from it.
            // Both the sheet and the preview are static, self-contained images.
            if (kind === 'png') options.push({ name, displayName: name, url: 'data:image/png;base64,' + data })
            else {
                const text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(data), c => c.charCodeAt(0)))
                if (kind === 'template') {
                    const dsl: RmTemplate = JSON.parse(text)
                    if (Array.isArray(dsl.items)) options.push({ name, dsl, landscape: dsl.orientation === 'landscape',
                        displayName: typeof dsl.name === 'string' && dsl.name ? dsl.name : name })
                } else if (kind === 'svg' && /<svg\b/.test(text) &&
                    !/<!DOCTYPE|<\s*(?:script|foreignObject|image|use)\b|\bon\w+\s*=|href\s*=|@import|url\s*\(/i.test(text)) {
                    options.push({ name, displayName: name, url: 'data:image/svg+xml;base64,' + data })
                }
            }
        } catch { /* Leave the page usable if an optional file is malformed. */ }
    }
    return options
}

function imageFor(sheet: Sheet | undefined, geo: PageGeometry | null) {
    if (!geo || !sheet?.dsl) return sheet?.url
    const [w, h] = geo.templateSize ?? [1404, 1872]
    const width = sheet.landscape ? h : w
    const viewportWidth = Math.round(geo.w / RM_SCALE)
    try {
        const svg = renderTemplateSvg(sheet.dsl, {
            width, height: sheet.landscape ? w : h, viewportWidth,
            viewportX: (width - viewportWidth) / 2, fillHeight: Math.ceil(geo.h / RM_SCALE),
        })
        return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
    } catch { return undefined }
}

export function useTemplates(source: Source | undefined, geo: PageGeometry | null) {
    const [options, setOptions] = useState<Sheet[]>()
    const [current, setCurrent] = useState(source?.current)
    const [preview, setPreview] = useState<string | null>(null)
    useEffect(() => {
        if (!source) return
        let revision = 0
        source.changed = setCurrent
        source.refresh = () => {
            const read = ++revision
            void source.load().then(sheets).catch(() => [blank]).then(items => {
                if (read === revision) setOptions(items)
            })
        }
        source.refresh()
        return () => { ++revision; delete source.changed; delete source.refresh }
    }, [source])
    const selected = preview ?? current
    const sheet = options?.find(s => s.name === selected)
    const image = useMemo(() => imageFor(sheet, geo), [sheet, geo])
    const savedImage = selected === current ? image : imageFor(options?.find(s => s.name === current), geo)
    return { image, savedImage, panel: source && <TemplatePanel {...{ options, current, image, selected, sheet, setPreview }} pick={source.pick} /> }
}

function TemplatePanel({ options, current, image, selected, sheet, setPreview, pick }: {
    options: Sheet[] | undefined; current: string | undefined; image: string | undefined
    selected: string | undefined; sheet: Sheet | undefined
    setPreview(name: string | null): void; pick(name: string): void
}) {
    const [open, setOpen] = useNotebookPanel('template')
    const [query, setQuery] = useState('')
    useEffect(() => {
        if (!open) { setQuery(''); setPreview(null) }
    }, [open, setPreview])
    const matches = options?.filter(item => `${item.displayName} ${item.landscape ? 'landscape' : 'portrait'}`
        .toLowerCase().includes(query.trim().toLowerCase()))
    return (
        <NotebookPanel id="template" title="Page templates">
            <div className="wf-template-search">
                <TldrawUiInput aria-label="Search templates" placeholder="Search templates…" iconLeft="search"
                    value={query} onValueChange={value => { setQuery(value); setPreview(null) }}
                    onCancel={() => setOpen(false)} />
            </div>
            <div className="wf-template-picker">
                <div className="wf-template-options" onPointerLeave={() => setPreview(null)}
                    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setPreview(null) }}>
                    {!options && <div className="wf-dock-message" role="status">Loading templates…</div>}
                    {matches?.length === 0 && <div className="wf-dock-message" role="status">No matching templates</div>}
                    {matches?.map(({ name, displayName, landscape }) => (
                        <TldrawUiButton type="menu" key={name} data-testid={`template-pick-${name}`}
                            aria-pressed={name === current} aria-label={landscape ? `${displayName}, Landscape` : displayName}
                            onPointerEnter={event => { if (event.pointerType !== 'touch') setPreview(name) }}
                            onFocus={event => { if (event.currentTarget.matches(':focus-visible')) setPreview(name) }}
                            onClick={() => { setOpen(false); if (name !== current) pick(name) }}>
                            <TldrawUiButtonIcon icon={name === current ? 'check' : 'none'} small />
                            <TldrawUiButtonLabel>{displayName}</TldrawUiButtonLabel>
                            {landscape && <small>Landscape</small>}
                        </TldrawUiButton>
                    ))}
                </div>
                <figure className="wf-template-preview">
                    <div className={sheet?.landscape ? 'wf-template-landscape' : undefined}>
                        {image && <img src={image} alt="" />}
                    </div>
                    <figcaption>
                        <span>{sheet?.displayName ?? selected}</span>
                        <small>{!image && selected !== 'Blank' ? 'Unavailable' : sheet?.landscape ? 'Landscape'
                            : selected === current ? 'Current template' : 'Preview'}</small>
                    </figcaption>
                </figure>
            </div>
        </NotebookPanel>
    )
}
