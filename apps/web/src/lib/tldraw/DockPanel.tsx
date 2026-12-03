import { useEffect, useRef, type ReactNode } from 'react'

export function DockPanel({ panel, title, children }: {
    panel: string
    title: string
    children: ReactNode
}) {
    const heading = useRef<HTMLHeadingElement>(null)
    useEffect(() => {
        // Let the SDK close its menu and restore focus to the trigger first.
        // Sync opens from its own toggle and leaves that button focused.
        if (panel === 'sync') return
        const trigger = heading.current?.closest('.wf-editor-root')
            ?.querySelector('[data-testid="main-menu.button"]')
        const focusHeading = () => heading.current?.focus({ preventScroll: true })
        if (trigger && trigger === document.activeElement && trigger.getAttribute('aria-expanded') !== 'true') {
            focusHeading()
        } else {
            trigger?.addEventListener('focus', focusHeading, { once: true })
            return () => trigger?.removeEventListener('focus', focusHeading)
        }
    }, [panel])

    return (
        <section id={`wf-${panel}-panel`} data-testid={`${panel}-panel`} className="wf-panel" aria-labelledby={`wf-${panel}-heading`}>
            <h2 ref={heading} tabIndex={-1} id={`wf-${panel}-heading`} className="wf-panel-head">{title}</h2>
            {children}
        </section>
    )
}
