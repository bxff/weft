<script lang="ts">
    import { onMount } from 'svelte'
    import { hasUnresolvedLayer } from '@weft/sync-engine'
    import { document_pages } from '../../../../../device/target/revisions/weft_revisions.js'
    import { needsPaper, type Branches, type Review, type PageChange, type Resolution } from '../../../../../device/revisions/branches'
    import type { NotebookPage } from '../tldraw/controller'
    import Editor from '../Editor.svelte'
    import { NotebookPdf } from '../pdf-render'
    import { pageView } from './page'

    let { manager, review, page, side, choices, templates, status }: {
        manager: Branches
        review: Review
        page: PageChange
        side: 'main' | 'branch' | 'after'
        choices: ReadonlyMap<string, Resolution['choice']>
        templates: () => Promise<Uint8Array | undefined>
        status: (state: 'loading' | 'ready' | 'failed') => void
    } = $props()

    let canvas = $state.raw<NotebookPage>()
    let missing = $state(false)
    let failure = $state(false)
    let caption = $state('')
    let failPreview: (() => void) | undefined

    onMount(() => {
        const pdf = new NotebookPdf()
        const stop = new AbortController()
        const { signal } = stop
        let dispose: (() => void) | undefined
        status('loading')
        function release() {
            stop.abort()
            pdf.close()
            const close = dispose
            dispose = undefined
            close?.()
        }
        function fail() {
            if (signal.aborted) return
            failure = true
            clearTimeout(timer)
            release()
            status('failed')
        }
        failPreview = fail
        const timer = setTimeout(fail, 30_000)
        function ready() {
            clearTimeout(timer)
            if (!signal.aborted && !failure) status('ready')
        }
        void (async () => {
            const input = side === 'after' ? await manager.result(review, page.id, choices)
                : page[side] ? await manager.preview(review, page.id, side) : undefined
            if (signal.aborted) return input?.dispose?.()
            dispose = input?.dispose
            if (!input) {
                if (side === 'after' && needsPaper(page, choices)) return fail()
                missing = true
                return ready()
            }
            // Page names and order can change without moving any ink. Read
            // each caption from the same frozen selection as its canvas.
            const read = (key: string, request?: AbortSignal) =>
                input.read(key, request ? AbortSignal.any([signal, request]) : signal)
            const [content, name] = await Promise.all([read('content'), read('page-' + page.id + '/name')])
            if (signal.aborted) return
            const number = content ? document_pages(content).indexOf(page.id) + 1 : 0
            if (!number) return fail()
            const { template, source } = input.journal
            const label = name && new TextDecoder('utf-8', { fatal: true }).decode(name)
            const paper = source?.fileIndex != null ? 'PDF page ' + (source.fileIndex + 1)
                : template && template !== 'Blank' ? template : ''
            caption = ['Page ' + number, label, paper].filter(Boolean).join(' · ')
            if (hasUnresolvedLayer(input.journal.doc)) return fail()
            const view = await pageView(page.id, input.journal, read, pdf, signal, 'fit', templates)
            view.requireFullPreview = true
            view.ready = ready
            view.hiddenShapes = shapes => { if (shapes.length) fail() }
            view.status = event => { if (typeof event === 'object') fail() }
            if (!signal.aborted) canvas = view
        })().catch(fail)
        return () => {
            clearTimeout(timer)
            failPreview = undefined
            release()
        }
    })
</script>

<div class="sheet">
    {#if failure}
        <p role="alert">Couldn’t display this page in full. Refresh the review to try again.</p>
    {:else if missing}
        <p>{side === 'after' ? 'Page removed' : 'Page absent'}</p>
    {:else if canvas}
        <Editor inline docId={review.branch.id} pageId={page.id} notebook={canvas}
            failed={() => failPreview?.()} />
    {:else}
        <p role="status">Opening preview…</p>
    {/if}
</div>
{#if caption && !failure}
    <small title={caption}>{caption}</small>
{/if}

<style>
    small { color: var(--gray-8); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    .sheet {
        position: relative;
        isolation: isolate;
        overflow: hidden;
        display: grid;
        place-items: center;
        flex: 1;
        min-height: 13rem;
        border: 1px solid var(--gray-3);
        border-radius: 8px;
        background: var(--gray-1);
        color: var(--gray-8);
        text-align: center;
    }
    .sheet p { max-width: 22rem; padding: 1rem; }
</style>
