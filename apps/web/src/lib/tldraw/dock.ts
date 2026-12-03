/**
 * Dock panel exclusivity: layers/history/template panels share one fixed
 * position, so opening one closes the others.
 */
export function announceDockOpen(id: string): void {
    window.dispatchEvent(new CustomEvent('weft:dock-open', { detail: id }))
}

export function onOtherDockOpen(id: string, close: () => void): () => void {
    return watchDockOpen(id, (open) => {
        if (!open) close()
    })
}

export function watchDockOpen(id: string, onChange: (open: boolean) => void): () => void {
    const handler = (e: Event) => onChange((e as CustomEvent).detail === id)
    window.addEventListener('weft:dock-open', handler)
    return () => window.removeEventListener('weft:dock-open', handler)
}
