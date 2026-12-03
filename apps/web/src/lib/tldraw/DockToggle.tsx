import type { ReactNode } from 'react'

const icons = {
    layers: 'm12 3 9 5-9 5-9-5 9-5Zm9 9-9 5-9-5m18 5-9 5-9-5',
    history: 'M4 11a8 8 0 1 1 2 6M4 5v6h6m2-3v5l3 2',
    template: 'M6 3h8l4 4v14H6V3Zm8 0v5h4M9 12h6m-6 4h6',
}

export function DockToggle({ panel, open, label, onToggle }: {
    panel: keyof typeof icons
    open: boolean
    label: string
    onToggle: () => void
}) {
    return (
        <button
            type="button"
            data-testid={`${panel}-toggle`}
            aria-expanded={open}
            aria-controls={open ? `wf-${panel}-panel` : undefined}
            className="wf-dock-item"
            title={label}
            onClick={onToggle}
        >
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round">
                <path d={icons[panel]} />
            </svg>
            <span className="wf-dock-label">{label}</span>
        </button>
    )
}

export function DockPanel({ panel, title, children }: {
    panel: string
    title: string
    children: ReactNode
}) {
    return (
        <section id={`wf-${panel}-panel`} data-testid={`${panel}-panel`} className="wf-panel" aria-labelledby={`wf-${panel}-heading`}>
            <h2 id={`wf-${panel}-heading`} className="wf-panel-head">{title}</h2>
            {children}
        </section>
    )
}
