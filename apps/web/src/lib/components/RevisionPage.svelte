<script lang="ts">
    import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist'

    let { document, index, label, status }: {
        document: Promise<PDFDocumentProxy>; index: number; label: string
        status: (index: number, state: 'loading' | 'ready' | 'error') => void
    } = $props()
    let host: HTMLDivElement
    let error = $state('')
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
            canvas.className = 'mx-auto max-h-[45vh] max-w-full object-contain'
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

<div bind:this={host}></div>
{#if error}<p role="status">{error}</p>{/if}
