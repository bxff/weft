<script lang="ts">
    import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'
    import { fetchThumbnail } from '$lib/authedAsset'

    let { document, index, label, status, thumbnail, inkHref }: {
        document: Promise<PDFDocumentProxy>; index: number; label: string
        status: (index: number, state: 'loading' | 'ready' | 'error') => void
        thumbnail?: string
        inkHref?: string
    } = $props()
    let host: HTMLDivElement
    let error = $state('')
    let tabletImage = $state<string | null>(null)
    let view = $state<'tablet' | 'pdf'>('tablet')

    // The tablet renders this image at sync time. The verified PDF underneath
    // determines comparison readiness even if the thumbnail is unavailable.
    $effect(() => {
        const path = thumbnail
        tabletImage = null
        view = 'tablet'
        if (!path) return
        const controller = new AbortController()
        const { signal } = controller
        void fetchThumbnail(path, undefined, signal).then(async result => {
            if (signal.aborted) return
            tabletImage = result.url
            const fresh = await result.fresh
            if (!signal.aborted && fresh !== undefined) tabletImage = fresh
        }).catch(() => {})
        return () => controller.abort()
    })

    $effect(() => {
        const source = document
        const pageIndex = index
        const container = host
        let active = true
        let paint: RenderTask | undefined
        error = ''
        status(pageIndex, 'loading')
        container.replaceChildren()
        async function show() {
            const page = await (await source).getPage(pageIndex + 1)
            if (!active) return
            const size = page.getViewport({ scale: 1 })
            const viewport = page.getViewport({ scale: 1000 / Math.max(size.width, size.height) })
            const canvas = window.document.createElement('canvas')
            canvas.width = Math.max(1, Math.ceil(viewport.width))
            canvas.height = Math.max(1, Math.ceil(viewport.height))
            canvas.className = 'block h-auto w-full'
            canvas.setAttribute('aria-label', label)
            paint = page.render({ canvas, viewport })
            await paint.promise
            if (active) { container.replaceChildren(canvas); status(pageIndex, 'ready') }
        }
        void show().catch(reason => {
            if (!active) return
            error = reason instanceof Error ? reason.message : 'Page preview unavailable.'
            status(pageIndex, 'error')
        })
        return () => { active = false; paint?.cancel() }
    })
</script>

<div class="revision-sheet relative">
    <div bind:this={host} aria-hidden={tabletImage && view === 'tablet' ? 'true' : undefined}></div>
    {#if tabletImage && view === 'tablet' && !error}
        <img src={tabletImage} alt="Last synced tablet preview of this page" draggable="false"
            class="absolute inset-0 h-full w-full bg-white object-contain" onerror={() => tabletImage = null} />
    {/if}
</div>
{#if inkHref}
    <div class="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-[12px] text-gray-7">
        {#if tabletImage && !error}
            <select aria-label="Original page preview" bind:value={view} class="cursor-pointer bg-gray-0 text-gray-b">
                <option value="tablet">Last tablet preview</option>
                <option value="pdf">PDF background</option>
            </select>
        {:else}<span>PDF background</span>{/if}
        <a class="wf-nav underline" href={inkHref} target="_blank" rel="noopener">Open handwriting&nbsp;↗</a>
    </div>
{/if}
{#if error}<p role="status">{error}</p>{/if}

<style>
    .revision-sheet {
        background: var(--paper-surface);
        box-shadow: 0 0 0 1px var(--paper-line);
    }
    .revision-sheet :global(canvas) {
        max-height: var(--revision-preview-height, none);
        object-fit: contain;
    }
    @media (pointer: coarse) {
        select, a { min-height: 44px; }
        a { display: inline-flex; align-items: center; }
    }
</style>
