<script lang="ts">
    import { onMount } from 'svelte'
    import { afterNavigate, beforeNavigate, goto } from '$app/navigation'
    import { navigating } from '$app/state'
    import type { NotebookReplica, StudioController } from './tldraw/controller'
    import { replicaLockKey, useReplica } from './replicaSweep'
    import { loadNotebookEditor } from './loadNotebookEditor'
    import { readCachedDocumentList } from './library-cache'
    import { createPageTemplateSource } from './page-template'
    import { getAuthToken, libraryViewScope, watchGuardedPageScope } from './auth'
    import { idb } from './idb'
    import { isCurrentTransport, transport } from './transport'
    import type { PdfPreview } from './pdf-preview'
    import type { HeldImage } from '@weft/sync-engine'

    let { docId, pageId, replica, templateName, requireFreshBootstrap, menuTarget }: {
        docId: string; pageId: string; replica?: NotebookReplica; templateName?: string
        requireFreshBootstrap?: boolean; menuTarget?: HTMLElement
    } = $props()
    const loadTemplate = createPageTemplateSource()
    $effect(() => {
        if (downloadFailed || !templateName || templateName === 'Blank') return
        return loadTemplate(templateName).release
    })
    let loadingEditor = $state(true)
    let downloadFailed = $state(false)
    // Protect the offline page as soon as its route mounts, including while
    // the editor bundle is still downloading.
    $effect.pre(() => {
        if (downloadFailed) return
        const key = replicaLockKey(`${docId}/${pageId}`, replica?.account.key)
        const lifetime = new AbortController()
        void useReplica(key, lifetime.signal).catch(() => {})
        return () => lifetime.abort()
    })
    let container: HTMLDivElement

    let root: import('react-dom/client').Root | null = null
    let createElement: typeof import('react').createElement | null = null
    let TldrawApp: typeof import('./tldraw/TldrawApp').TldrawApp | null = null
    let initialRead: { docId: string; pageId: string; abort: AbortController } | undefined
    let pdfOpen: { key: string; abort: AbortController; preview?: Promise<PdfPreview | null> } | undefined
    function openPdfPreview(docId: string, pageId: string) {
        const key = `${docId}/${pageId}`
        if (pdfOpen?.key === key) return pdfOpen.preview
        pdfOpen?.abort.abort()
        const abort = new AbortController()
        const doc = readCachedDocumentList()?.find(doc => doc.id === docId)
        const index = doc?.pages.find(page => page.id === pageId)?.fileIndex
        const preview = (doc?.type === 'pdf' || doc?.type === 'epub') && index != null && index >= 0
            ? import('./pdf-preview').then(({ preparePdfPreview }) => preparePdfPreview(docId, index, abort.signal)).catch(() => null)
            : undefined
        pdfOpen = { key, abort, preview }
        return preview
    }
    let controller: StudioController | null = null
    let held = $state<HeldImage[]>([])
    let legacyHeld = $state(false)
    let imageRecoveryNeedsSecureConnection = $state(false)
    let imageNotice = $state('')
    let imageAction = $state(false)
    let unwatchImages: (() => void) | undefined
    let frozen: { docId: string; pageId: string; focus: HTMLElement | null } | null = null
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
        if (restoreFocus && focus?.isConnected && document.activeElement === document.body) {
            focus.focus({ preventScroll: true })
        }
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
        unwatchImages?.()
        controller = next
        held = []
        legacyHeld = false
        imageRecoveryNeedsSecureConnection = next?.interruptedImageRecovery === 'secure-connection-required'
        imageNotice = ''
        unwatchImages = next?.watchHeldImages((jobs, legacy) => { held = jobs; legacyHeld = legacy })
        // React can swap the persistent editor after SvelteKit has committed.
        if (next && frozen && (frozen.docId !== docId || frozen.pageId !== pageId)) resumeEditor()
        else if (next && focusObserver) restoreCanvasInput()
    }
    let saving = $state(false)
    let saveError = $state('')
    let navigation = 0
    let historyEntry = ''

    async function handleImage(id: string, discard = false) {
        const source = controller
        if (!source || imageAction || (discard && !window.confirm('Remove this local copy? This will not change the notebook on the relay.'))) return
        imageAction = true
        imageNotice = ''
        try {
            if (discard) await source.discardHeldImage(id)
            else {
                const { name, blob } = await source.downloadHeldImage(id)
                if (controller !== source) return
                const url = URL.createObjectURL(blob)
                const link = document.createElement('a')
                link.href = url
                link.download = name
                link.click()
                setTimeout(() => URL.revokeObjectURL(url), 10_000)
            }
        } catch (error) {
            if (controller === source) imageNotice = error instanceof Error ? error.message : 'This local image is unavailable.'
        } finally { imageAction = false }
    }
    afterNavigate(() => {
        historyEntry = JSON.stringify(history.state)
        if (frozen?.docId === docId && frozen.pageId === pageId) resumeEditor()
    })

    beforeNavigate((nav) => {
        if (!nav.willUnload) controller?.completeNavigationGesture()
        if (!controller?.hasUnsavedEdits && !saving) {
            if (nav.willUnload || !nav.to || frozen) return
            const focus = document.activeElement
            const outgoing = frozen = {
                docId, pageId,
                focus: focus instanceof HTMLElement && container.contains(focus) ? focus : null,
            }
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
        if (!replica && !requireFreshBootstrap) {
            const opening = initialRead = { docId, pageId, abort: new AbortController() }
            const { signal } = opening.abort
            const selectedScope = libraryViewScope()
            const source = transport()
            const selection = (async () => {
                // Wait for the same confirmed account as the editor, without
                // waiting for its JavaScript or opening an unscoped read.
                const [token, local] = await Promise.all([
                    getAuthToken(),
                    idb.get(`page/${opening.docId}/${opening.pageId}/state`),
                ])
                const scope = token && libraryViewScope(token)
                if (signal.aborted || local || !scope || !isCurrentTransport(source) ||
                    (selectedScope && scope !== selectedScope) ||
                    opening.docId !== docId || opening.pageId !== pageId || replica || requireFreshBootstrap) return null
                watchGuardedPageScope(() => {
                    if (!isCurrentTransport(source) || libraryViewScope() !== scope) opening.abort.abort()
                }, signal)
                return scope
            })()
            source.prepareFirstSnapshot(opening.docId, opening.pageId, selection, signal)
        }
        // The full-screen notebook includes controls and loading surfaces
        // outside the SDK canvas. Their pinch must not zoom the entire tab.
        const gestures = new AbortController()
        const gestureOptions = { capture: true, passive: false, signal: gestures.signal }
        window.addEventListener('wheel', event => {
            if (event.ctrlKey || event.metaKey) event.preventDefault()
        }, gestureOptions)
        for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
            window.addEventListener(type, event => event.preventDefault(), gestureOptions)
        }
        // Lazy-load React + tldraw so landing stays light. Root is created once
        // and reused; page/doc switches re-render TldrawApp instead of remounting.
        void (async () => {
            const nav = (window as unknown as { __weftNavAt?: number }).__weftNavAt ?? 0
            const since = () => (performance.now() - nav).toFixed(0)
            const modules = await loadNotebookEditor().catch(() => {
                initialRead?.abort.abort()
                if (!cancelled) downloadFailed = true
                return null
            })
            if (cancelled || !modules) return
            const [react, { createRoot }, mod] = modules
            console.debug(`weft:boot chunk-loaded +${since()}ms after nav`)
            createElement = react.createElement
            TldrawApp = mod.TldrawApp
            root = createRoot(container)
            root.render(createElement(TldrawApp, { docId, pageId, replica, requireFreshBootstrap, menuTarget,
                onController, loadTemplate, pdfPreview: openPdfPreview(docId, pageId) }))
            console.debug(`weft:boot react-render-called +${since()}ms after nav`)
        })()
        return () => {
            cancelled = true
            gestures.abort()
            initialRead?.abort.abort()
            pdfOpen?.abort.abort()
            focusObserver?.disconnect()
            focusObserver = undefined
            unwatchImages?.()
            root?.unmount()
            root = null
        }
    })

    // Re-render (not remount) on route change: TldrawApp keeps one <Tldraw>
    // mounted and swaps content internally.
    $effect(() => {
        const d = docId
        const p = pageId
        const current = replica
        const fresh = requireFreshBootstrap
        const menu = menuTarget
        if (initialRead && (d !== initialRead.docId || p !== initialRead.pageId || current || fresh)) {
            initialRead.abort.abort()
            initialRead = undefined
        }
        const pdfPreview = openPdfPreview(d, p)
        if (root && createElement && TldrawApp) {
            root.render(createElement(TldrawApp, { docId: d, pageId: p, replica: current,
                requireFreshBootstrap: fresh, menuTarget: menu, onController, loadTemplate, pdfPreview }))
        }
    })
</script>

<div bind:this={container} class="fixed inset-0"></div>

{#if imageRecoveryNeedsSecureConnection}
    <p class="fixed bottom-3 left-3 z-[500] max-w-72 border bg-white px-3 py-2 text-xs text-black" data-testid="image-connection-help">
        To recover interrupted photo uploads, open Weft over HTTPS or at localhost.
    </p>
{:else if held.length || legacyHeld}
    <details class="fixed bottom-3 left-3 z-[500] max-w-72 border bg-white px-3 py-2 text-xs text-black" data-testid="held-images">
        <summary>{held.length ? `${held.length} image ${held.length === 1 ? 'save needs' : 'saves need'} attention` : 'Older image draft needs attention'}</summary>
        {#if legacyHeld}<p class="my-2">An older draft is still on this browser, but its account cannot be verified. It was not sent again.</p>{/if}
        {#each held as job (job.id)}
            <div class="my-2" data-testid="held-image">
                <p>{job.uncommitted ? 'Not placed. You can download the photo and add it again.' : 'Placement not confirmed. Check this notebook before adding the photo again.'}</p>
                <button type="button" class="mr-2 underline" disabled={imageAction} onclick={() => handleImage(job.id)}>Download photo</button>
                <button type="button" class="underline" disabled={imageAction} onclick={() => handleImage(job.id, true)}>Remove local copy</button>
            </div>
        {/each}
        {#if imageNotice}<p role="alert">{imageNotice}</p>{/if}
    </details>
{/if}

{#if loadingEditor && !downloadFailed}
    <div role="status" class="wf-editor-opening wf-editor-surface z-10">
        <span>Opening this page</span>
    </div>
{:else if downloadFailed}
    <div role="alert" class="fixed bottom-4 left-1/2 z-[500] -translate-x-1/2 rounded bg-white px-3 py-2 text-black">
        Could not load the editor.
        <button type="button" class="underline" onclick={() => window.location.reload()}>Reload page</button>
    </div>
{:else if saving || saveError}
    <div role="alert" class="fixed bottom-4 left-1/2 z-[500] -translate-x-1/2 bg-white p-3 text-black">
        {saving ? 'Saving your latest edits…' : saveError}
    </div>
{/if}
