import { useEffect, useRef, type ReactNode } from 'react'
import {
    TldrawUiButton,
    TldrawUiPopover,
    TldrawUiPopoverContent,
    TldrawUiPopoverTrigger,
    useEditor,
    useMenuIsOpen,
    useValue,
} from 'tldraw'
import { FileText, Layers } from 'lucide-react'
import { announceDockOpen, focusDockTrigger, watchDock, type DockPanel } from './dock'

type Panel = Extract<DockPanel, 'layers' | 'template'>

export function useNotebookPanel(id: Panel) {
    return useMenuIsOpen(`weft-${id}`)
}

export function NotebookPanel({ id, title, children }: { id: Panel; title: string; children: ReactNode }) {
    const trigger = useRef<HTMLButtonElement>(null)
    const [open, setOpen] = useNotebookPanel(id)
    useEffect(() => watchDock(id, setOpen), [id, setOpen])
    useEffect(() => {
        const button = trigger.current
        if (!open || !button) return
        // On phones the SDK anchor is hidden, so return keyboard focus to
        // the visible menu instead when Escape dismisses the panel.
        const restoreOnEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && getComputedStyle(button).visibility === 'hidden') {
                requestAnimationFrame(() => focusDockTrigger(button))
            }
        }
        window.addEventListener('keydown', restoreOnEscape, true)
        return () => window.removeEventListener('keydown', restoreOnEscape, true)
    }, [open])
    const editor = useEditor()
    const viewport = useValue('editor panel viewport', () => editor.getViewportScreenBounds(), [editor])
    const container = trigger.current?.closest('.tl-container')?.getBoundingClientRect() ?? viewport
    const wide = container.width > 640
    const triggerBounds = trigger.current?.getBoundingClientRect()
    const triggerLeft = triggerBounds?.left ?? container.right - 156
    const offset = wide ? Math.max(8, triggerLeft - (container.right - 164)) : 8
    const alignOffset = wide ? (triggerBounds?.height ?? 40) + 6 : 0
    const Icon = id === 'layers' ? Layers : FileText
    return (
        <TldrawUiPopover id={`weft-${id}`} className="wf-dock-popover-anchor" onOpenChange={open => { if (open) announceDockOpen(id) }}>
            <TldrawUiPopoverTrigger>
                <TldrawUiButton ref={trigger} type="icon" className="wf-dock-trigger" title={title} tooltip={title}
                    data-testid={`${id}-toggle`}>
                    <Icon aria-hidden="true" />
                </TldrawUiButton>
            </TldrawUiPopoverTrigger>
            {open && <TldrawUiPopoverContent side={wide ? 'left' : 'bottom'} align={wide ? 'start' : 'end'}
                alignOffset={alignOffset} sideOffset={offset}
                collisionPadding={8} autoFocusFirstButton={false}>
                <div className="wf-dock-popover" data-panel={id} data-testid={`${id}-panel`} role="region" aria-label={title}>
                    {children}
                </div>
            </TldrawUiPopoverContent>}
        </TldrawUiPopover>
    )
}
