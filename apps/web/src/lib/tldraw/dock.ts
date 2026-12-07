export type DockPanel = 'layers' | 'history' | 'template' | 'sync'

/** Only one of the panels sharing the dock position can be open. */
export function announceDockOpen(id: DockPanel): void {
    window.dispatchEvent(new CustomEvent('weft:dock-open', { detail: id }))
}

export function watchDock(id: DockPanel, setOpen: (open: boolean) => void): () => void {
    const handler = (e: Event) => setOpen((e as CustomEvent<DockPanel>).detail === id)
    window.addEventListener('weft:dock-open', handler)
    return () => window.removeEventListener('weft:dock-open', handler)
}
