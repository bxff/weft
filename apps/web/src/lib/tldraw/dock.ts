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

/** Compact layouts open the same panels from the editor menu. */
export function focusDockTrigger(trigger: HTMLButtonElement | null): void {
    if (!trigger?.isConnected) return
    const target = getComputedStyle(trigger).visibility === 'hidden'
        ? trigger.closest('.wf-notebook')?.querySelector<HTMLButtonElement>('.wf-header-menu button')
        : trigger
    target?.focus()
}
