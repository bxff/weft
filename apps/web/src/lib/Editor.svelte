<script lang="ts">
    import { onMount } from 'svelte'
    import { afterNavigate, beforeNavigate, goto } from '$app/navigation'
    import { navigating } from '$app/state'
    import type { NotebookPage, StudioController } from './tldraw/controller'
    import { loadNotebookEditor } from './loadNotebookEditor'

    let { docId, pageId, notebook, menuTarget, draftTarget, suspended = false, inline = false, failed }: {
        docId: string; pageId: string; notebook: NotebookPage; menuTarget?: HTMLElement | undefined; suspended?: boolean
        draftTarget?: HTMLElement | undefined
        inline?: boolean; failed?: (message: string) => void
    } = $props()

    let loadingEditor = $state(true)
    let loadError = $state('')
    let container: HTMLDivElement

    let root: import('react-dom/client').Root | null = null
    let render: ((target: HTMLElement | undefined, suspended: boolean, draft: HTMLElement | undefined) => void) | undefined
    let controller: StudioController | null = null
    // Making the canvas inert releases its keyboard focus. Restore it
    // only if the user hasn't moved to a different control in the meantime.
    export function captureFocus() {
        const element = document.activeElement
        if (!(element instanceof HTMLElement) || !container.contains(element)) return
        return {
            blur: () => element.blur(),
            restore() {
                if (element.isConnected && document.activeElement === document.body)
                    element.focus({ preventScroll: true })
            },
        }
    }

    let frozen: { docId: string; pageId: string; focus: ReturnType<typeof captureFocus> } | null = null
    let focusObserver: MutationObserver | undefined
    function restoreCanvasInput() {
        const canvas = container.querySelector('.tl-canvas')
        if (!focusObserver || !controller || !canvas || canvas.closest('[inert]')) return
        focusObserver.disconnect()
        focusObserver = undefined
        controller.restoreNavigationFocus()
    }
    function resumeEditor(restoreFocus = false) {
        if (!frozen) return
        const focus = frozen.focus
        frozen = null
        container.inert = false
        if (restoreFocus) focus?.restore()
        // The React editor can still be inert while its next controller opens.
        // Resume SDK input only after that canvas is ready for editing.
        if (!focusObserver) {
            focusObserver = new MutationObserver(restoreCanvasInput)
            focusObserver.observe(container, { attributes: true, attributeFilter: ['inert'], subtree: true })
        }
        restoreCanvasInput()
    }
    function watchNavigation(completion: Promise<void>, outgoing: NonNullable<typeof frozen>) {
        void completion.catch(() => {
            if (frozen !== outgoing) return
            const replacement = navigating.complete
            if (replacement && replacement !== completion) {
                // SvelteKit skips beforeNavigate for some superseding
                // transitions. Keep the outgoing editor frozen for those too.
                watchNavigation(replacement, outgoing)
            } else {
                resumeEditor(true)
            }
        })
    }
    const onController = (next: StudioController | null) => {
        if (next) loadingEditor = false
        controller = next
        if (next && focusObserver) restoreCanvasInput()
    }
    let saving = $state(false)
    let saveError = $state('')
    let navigation = 0
    let historyEntry = ''

    export function idleNotebook() {
        return controller?.idleNotebook
    }

    export function imagesOnline() {
        controller?.imagesOnline()
    }

    export function guestTextDraft() {
        return controller?.guestTextDraft
    }

    export function resumeInput() {
        controller?.restoreNavigationFocus()
    }

    export async function save() {
        notebook.camera?.flush?.()
        controller?.completeNavigationGesture()
        controller?.blurForNavigation()
        await controller?.saveBeforeNavigation()
    }

    afterNavigate(() => {
        historyEntry = JSON.stringify(history.state)
        if (frozen?.docId === docId && frozen.pageId === pageId) resumeEditor()
    })

    beforeNavigate((nav) => {
        if (inline) return
        if (!nav.willUnload) controller?.completeNavigationGesture()
        if (!controller?.hasUnsavedEdits && !saving) {
            if (nav.willUnload || !nav.to || frozen) return
            const outgoing = frozen = { docId, pageId, focus: captureFocus() }
            // The destination may still be loading. Stop input before passing
            // the last durability check, even if the editor started clean.
            container.inert = true
            outgoing.focus?.blur()
            controller?.blurForNavigation()
            if (!controller?.hasUnsavedEdits) {
                watchNavigation(nav.complete, outgoing)
                return
            }
            resumeEditor()
        }
        nav.cancel()
        if (nav.willUnload || !nav.to) return
        const attempt = ++navigation
        const outgoing = controller
        const destination = nav.to.url
        // A cancelled back/forward navigation first returns to the old history
        // entry. Wait for that restoration before replaying its delta.
        const restored = nav.type === 'popstate'
            ? new Promise<void>((resolve, reject) => {
                const expected = historyEntry
                const timeout = setTimeout(() => {
                    window.removeEventListener('popstate', listener)
                    reject(new Error('History restoration did not complete'))
                }, 5000)
                const listener = (event: PopStateEvent) => {
                    if (JSON.stringify(event.state) !== expected) return
                    clearTimeout(timeout)
                    window.removeEventListener('popstate', listener)
                    resolve()
                }
                window.addEventListener('popstate', listener)
            }) : Promise.resolve()
        saving = true
        saveError = ''
        void (async () => {
            try {
                await Promise.all([outgoing?.saveBeforeNavigation(), restored])
                if (attempt !== navigation) return
                saving = false
                if (nav.type === 'popstate') history.go(nav.delta)
                else await goto(destination)
            } catch {
                if (attempt !== navigation) return
                saving = false
                saveError = 'Your latest edits could not be saved on this device. Stay on this page and try again.'
            }
        })()
    })

    onMount(() => {
        let cancelled = false
        // The full-screen notebook includes controls and loading surfaces
        // outside the SDK canvas. Their pinch must not zoom the entire tab.
        const gestures = new AbortController()
        const gestureOptions = { capture: true, passive: false, signal: gestures.signal }
        const target = inline ? container : window
        target.addEventListener('wheel', event => {
            if (!(event instanceof WheelEvent)) return
            if (event.ctrlKey || event.metaKey) event.preventDefault()
        }, gestureOptions)
        for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
            target.addEventListener(type, event => event.preventDefault(), gestureOptions)
        }
        const report = (message: string) => { if (!cancelled) failed?.(message) }
        void (async () => {
            const modules = await loadNotebookEditor()
            if (cancelled) return
            const [react, { createRoot }, mod] = modules
            root = createRoot(container, { onUncaughtError: () => {
                if (cancelled) return
                loadError = 'Couldn’t display this page.'
                report(loadError)
            } })
            render = (target, suspended, draft) => root?.render(react.createElement(mod.TldrawApp, {
                notebook, pageId, menuTarget: target, draftTarget: draft, onController, suspended, inline, failed: report,
            }))
            render(menuTarget, suspended, draftTarget)
        })().catch(() => {
            if (cancelled) return
            loadError = 'Could not load the editor.'
            report(loadError)
        })
        return () => {
            cancelled = true
            gestures.abort()
            focusObserver?.disconnect()
            focusObserver = undefined
            render = undefined
            root?.unmount()
            root = null
        }
    })

    // Read these props even when React is still loading. A dialog can open
    // or close between this effect's first run and the editor mounting.
    $effect(() => {
        const target = menuTarget
        const paused = suspended
        const draft = draftTarget
        render?.(target, paused, draft)
    })
</script>

<div bind:this={container} class="inset-0" class:absolute={inline} class:fixed={!inline}></div>

{#if loadingEditor && !loadError}
    <div role="status" class="wf-editor-opening wf-editor-surface z-10" style:position={inline ? 'absolute' : undefined}>
        <span>Opening this page</span>
    </div>
{:else if loadError}
    <div role="alert" class:absolute={inline} class:fixed={!inline} class="bottom-4 left-1/2 z-[500] -translate-x-1/2 rounded bg-white px-3 py-2 text-black">
        {loadError}
        {#if !inline}<button type="button" class="underline" onclick={() => window.location.reload()}>Reload page</button>{/if}
    </div>
{:else if saving || saveError}
    <div role="alert" class:absolute={inline} class:fixed={!inline} class="bottom-4 left-1/2 z-[500] -translate-x-1/2 bg-white p-3 text-black">
        {saving ? 'Saving your latest edits…' : saveError}
    </div>
{/if}
