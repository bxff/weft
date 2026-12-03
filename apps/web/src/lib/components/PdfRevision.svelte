<script lang="ts">
    import { onMount, tick } from 'svelte'
    import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist'
    import type { DocumentInfo } from '@weft/sync-engine'
    import { importName, importSession } from '$lib/document-import'
    import RevisionPage from './RevisionPage.svelte'

    let { scope, original, file, close, saved }: {
        scope: string; original: DocumentInfo; file: File; close: () => void; saved: (id: string, name: string) => void
    } = $props()
    type Preview = {
        token: string; matches: (number | null)[]; pageCount: number; pageIds: string[]
        oldSourceSha256: string; oldIndices: (number | null)[]; unavailable: boolean[]
    }
    type PageStatus = { index: number; state: 'loading' | 'ready' | 'error' }
    let dialog: HTMLDialogElement
    let destination = $state<HTMLSelectElement>()
    let session: ReturnType<typeof importSession>
    let preview = $state.raw<Preview | null>(null)
    // undefined still needs a decision, null is an explicit skip.
    let choices = $state<(number | null | undefined)[]>([])
    let reviewing = $state(0)
    let candidate = $state<number | null>(null)
    let busy = $state<'' | 'comparing' | 'saving'>('comparing')
    let message = $state('')
    let opened = $state(false)
    let expanded = $state<'original' | 'revised' | null>(null)
    let oldPdf = $state.raw<Promise<PDFDocumentProxy> | null>(null)
    let newPdf = $state.raw<Promise<PDFDocumentProxy> | null>(null)
    let left = $state.raw<PageStatus | null>(null)
    let right = $state.raw<PageStatus | null>(null)
    const oldIndex = $derived(preview?.oldIndices[reviewing] ?? null)
    const inkHref = $derived('/app/' + encodeURIComponent(original.id) + '/' + encodeURIComponent(preview?.pageIds[reviewing] ?? ''))
    const ready = $derived(candidate !== null && right?.state === 'ready' && right.index === candidate &&
        (oldIndex === null || (left?.state === 'ready' && left.index === oldIndex)))
    const previewFailed = $derived(right?.state === 'error' || (oldIndex !== null && left?.state === 'error'))
    const tasks: PDFDocumentLoadingTask[] = []
    const unmatched = $derived(preview?.matches.flatMap((m, i) => m === null ? [i] : []) ?? [])
    const remaining = $derived(choices.filter(c => c === undefined).length)
    const occupied = $derived(candidate !== null && choices.some((n, i) => n === candidate && i !== reviewing))
    const path = $derived('/api/documents/' + encodeURIComponent(original.id))
    const pages = (n: number) => n + (n === 1 ? ' page' : ' pages')

    onMount(() => {
        session = importSession(scope)
        void compare()
        return () => {
            session.abort()
            for (const task of tasks) void task.destroy().catch(() => {})
        }
    })

    async function openPdf(bytes: Promise<ArrayBuffer>) {
        const [data, pdfjs, worker] = await Promise.all([
            bytes, import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
        ])
        if (!session.current()) throw Error('The review closed.')
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default
        const task = pdfjs.getDocument({ data })
        tasks.push(task)
        return task.promise
    }

    async function originalBytes(sha: string) {
        const response = await session.request(path + '/file')
        if (response.status !== 200 || response.headers.get('etag') !== '"' + sha + '"') {
            await response.body?.cancel()
            throw Error('The original PDF changed. Compare the drafts again.')
        }
        return response.arrayBuffer()
    }

    function selectOld(index: number) {
        reviewing = index
        const target = choices[index] ?? null
        if (candidate !== target) right = null
        candidate = target
    }

    async function openReview() {
        if (!preview || busy) return
        if (!oldPdf) {
            oldPdf = openPdf(originalBytes(preview.oldSourceSha256))
            newPdf = openPdf(file.arrayBuffer())
            // Either pane can be empty until the reviewer selects a page.
            void oldPdf.catch(() => {})
            void newPdf.catch(() => {})
        }
        expanded = null
        opened = true
        await tick()
        if (!session.current() || !opened) return
        if (!dialog.open) dialog.showModal()
        destination?.focus({ preventScroll: true })
    }

    function decide(target: number | null) {
        choices[reviewing] = target
        const next = choices.indexOf(undefined)
        if (next >= 0) selectOld(next)
    }

    async function compare() {
        if (!session.current()) return
        busy = 'comparing'
        message = ''
        preview = null
        left = right = null
        oldPdf = newPdf = null
        for (const task of tasks.splice(0)) void task.destroy().catch(() => {})
        try {
            const response = await session.request(path + '/revision/preview', { method: 'POST', body: file })
            const data: Preview = await response.json()
            if (!session.current()) return
            if (!Array.isArray(data.pageIds) || !data.pageIds.length || data.pageIds.length !== original.pages.length ||
                !data.pageIds.every((id, i) => id === original.pages[i].id) ||
                !Array.isArray(data.matches) || data.matches.length !== data.pageIds.length ||
                !Array.isArray(data.oldIndices) || data.oldIndices.length !== data.pageIds.length ||
                !Array.isArray(data.unavailable) || data.unavailable.length !== data.pageIds.length ||
                !Number.isInteger(data.pageCount) || data.pageCount < 1 || data.pageCount > 650 ||
                !data.matches.every(n => n === null || (Number.isInteger(n) && n >= 0 && n < data.pageCount))) {
                throw Error('The original page list changed. Choose the PDF again from your library.')
            }
            choices = data.matches.map(n => n ?? undefined)
            preview = data
            busy = ''
            const first = data.matches.indexOf(null)
            if (first < 0) { await save(); return }
            selectOld(first)
            if (opened) await openReview()
        } catch (error) {
            if (session.current()) message = error instanceof Error ? error.message : 'Comparison failed.'
        } finally { busy = '' }
    }

    async function save() {
        if (!preview || busy || choices.includes(undefined)) return
        busy = 'saving'
        message = ''
        try {
            const name = importName(file)
            const params = new URLSearchParams({ name, token: preview.token })
            const form = new FormData()
            form.set('pdf', file)
            form.set('choices', JSON.stringify(choices))
            const response = await session.request(path + '/revision?' + params, { method: 'POST', body: form })
            const receipt = await response.json()
            if (typeof receipt?.id !== 'string' || !receipt.id || receipt.id === original.id) throw Error('The relay did not confirm the new draft.')
            if (session.current()) saved(receipt.id, name)
        } catch (error) {
            if (session.current()) message = error instanceof Error ? error.message : 'Saving failed.'
        } finally { busy = '' }
    }
</script>

{#snippet previewSize(side: 'original' | 'revised')}
    <button type="button" class="preview-size wf-nav" aria-pressed={expanded === side}
        aria-label={expanded === side ? 'Compare both pages' : `Enlarge ${side} page`}
        onclick={() => expanded = expanded === side ? null : side}>
        {expanded === side ? 'Compare both' : 'Enlarge'}
    </button>
{/snippet}

<div class="revision-inline flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[12px] leading-5 text-gray-9">
    {#if busy}<span role="status">{busy === 'saving' ? 'Saving draft…' : 'Comparing pages…'}</span>
    {:else if message && !opened}
        <span role="alert" class="w-full">{message}</span>
        {#if preview && !remaining}<button class="wf-link" onclick={save}>Retry save</button>{/if}
        <button class="wf-nav underline" onclick={compare}>Compare again</button>
    {:else if preview && unmatched.length}
        <button class="wf-link" aria-haspopup="dialog" title={'Compare ' + file.name} onclick={openReview}>{remaining ? 'Review ' + pages(remaining) : 'Finish review'}</button>
    {/if}
    {#if busy !== 'saving'}<button class="wf-nav" onclick={close}>Cancel</button>{/if}
</div>

<dialog bind:this={dialog} aria-labelledby="revision-title"
    oncancel={e => { if (busy === 'saving') e.preventDefault() }}
    onclose={() => opened = false}
    class="library-dialog revision-dialog">
    {#if opened}
        <header class="revision-header">
            <h2 id="revision-title">Review handwriting</h2>
            <span class="revision-progress" role="status">
                {#if busy === 'comparing'}Comparing pages…{:else if preview}{remaining ? pages(remaining) + ' left' : 'Ready to save'}{/if}
            </span>
            <button class="wf-nav" aria-label="Close review" disabled={busy === 'saving'} onclick={() => dialog.close()}>Close</button>
        </header>
        {#if preview && unmatched.length}
            <div class="revision-pair" data-expanded={expanded}>
                <div class="original-pane min-w-0">
                    <p class="truncate text-gray-f" title={original.name}>{original.name}</p>
                    <label class="page-control">Original page
                        <select aria-label={'Original page in ' + original.name} value={reviewing}
                            onchange={e => selectOld(Number(e.currentTarget.value))} disabled={!!busy}>
                            {#each unmatched as i}<option value={i}>{i + 1}</option>{/each}
                        </select>
                    </label>
                    {#if oldIndex !== null && oldPdf}
                        <RevisionPage document={oldPdf} index={oldIndex} label="Original PDF page"
                            thumbnail={path + '/pages/' + encodeURIComponent(preview.pageIds[reviewing]) + '/thumbnail'} {inkHref}
                            status={(index, state) => left = { index, state }} />
                        {@render previewSize('original')}
                    {:else if oldIndex === null}
                        <p class="text-gray-9">Notebook page</p>
                        <a class="wf-nav underline" target="_blank" rel="noopener" href={inkHref}>Open handwriting&nbsp;↗</a>
                    {/if}
                </div>
                <div class="revised-pane min-w-0">
                    <p class="truncate text-gray-f" title={file.name}>{importName(file)}</p>
                    <label class="page-control">Revised page
                        <select aria-label={'Page in ' + file.name} bind:this={destination} bind:value={candidate} onchange={() => right = null} disabled={!!busy}>
                            <option value={null}>Choose page…</option>
                            {#each Array(preview.pageCount) as _, i}<option value={i}>{i + 1}</option>{/each}
                        </select>
                    </label>
                    {#if newPdf && candidate !== null}
                        <RevisionPage document={newPdf} index={candidate} label="Revised PDF page"
                            status={(index, state) => right = { index, state }} />
                        {@render previewSize('revised')}
                    {/if}
                </div>
            </div>
        {/if}
        {#if message}<p role="alert" class="mx-4 mb-3 sm:mx-5">{message}</p>{/if}
        {#if preview || message || previewFailed}
            <footer class="revision-decisions">
                {#if preview && unmatched.length}
                    {#if preview.unavailable[reviewing]}<p>Sync this page to make its handwriting available.</p>
                    {:else if occupied}<p>Another original page uses this destination.</p>
                    {:else if candidate !== null && choices[reviewing] !== candidate}
                        <button class="library-dialog-button primary" disabled={!!busy || !ready} onclick={() => decide(candidate)}>Carry notes to page {candidate + 1}</button>
                    {/if}
                    {#if choices[reviewing] === null}<span class="text-gray-9">Page skipped</span>
                    {:else}
                        {#if choices[reviewing] !== undefined}<span class="text-gray-9">Carrying to page {choices[reviewing]! + 1}</span>{/if}
                        <button class="wf-nav underline" disabled={!!busy} onclick={() => decide(null)}>Skip page</button>
                    {/if}
                {/if}
                {#if preview && !remaining}
                    <button class="library-dialog-button primary" disabled={!!busy} onclick={save}>{busy === 'saving' ? 'Saving…' : 'Save new draft'}</button>
                {:else if remaining > 1}
                    <button class="wf-nav underline" disabled={!!busy} onclick={() => choices = choices.map(n => n === undefined ? null : n)}>Skip remaining pages</button>
                {/if}
                {#if message || previewFailed}<button class="wf-link" disabled={!!busy} onclick={compare}>Compare again</button>{/if}
            </footer>
        {/if}
    {/if}
</dialog>

<style>
    dialog.revision-dialog { width: min(50rem, calc(100vw - 24px)); }
    .revision-header, .revision-decisions {
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: .25rem 1rem;
        padding: .65rem 1.25rem;
        background: var(--paper-surface);
    }
    .revision-header { border-bottom: 1px solid var(--paper-line); }
    .revision-header h2 { color: var(--paper-ink); font-size: 15px; font-weight: 600; }
    .revision-header button { margin-inline-start: auto; }
    .revision-progress { color: var(--paper-muted); font-size: 12px; }
    .revision-pair {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 1.25rem;
        padding: 1rem 1.25rem;
    }
    .revision-decisions {
        position: sticky;
        bottom: 0;
        border-top: 1px solid var(--paper-line);
        font-size: 12px;
    }
    .page-control { display: flex; align-items: center; flex-wrap: wrap; gap: .4rem; margin: .25rem 0 .65rem; font-size: 12px; color: var(--gray-9); }
    .page-control select { max-width: 100%; padding: .15rem .35rem; border: 1px solid var(--gray-3); border-radius: var(--radius); background: var(--gray-0); color: var(--gray-b); }
    .preview-size { display: none; }
    @media (pointer: coarse) {
        .revision-inline button, .revision-dialog button, .revision-dialog select { min-height: 44px; }
    }
    @media (max-width: 35rem) {
        .revision-header { display: grid; grid-template-columns: 1fr auto; gap: 0 .5rem; padding: .5rem .85rem; }
        .revision-header h2 { font-size: 14px; }
        .revision-header .revision-progress { grid-row: 2; font-size: 11px; }
        .revision-header button { grid-row: 1 / 3; grid-column: 2; min-width: 44px; }
        .revision-pair { padding: .75rem .85rem; gap: .75rem; --revision-preview-height: 28dvh; }
        .revision-pair[data-expanded] { grid-template-columns: minmax(0, 1fr); --revision-preview-height: 57dvh; }
        .revision-pair[data-expanded="original"] .revised-pane, .revision-pair[data-expanded="revised"] .original-pane { display: none; }
        .page-control { flex-direction: column; align-items: stretch; gap: .15rem; }
        .preview-size { display: inline-flex; align-items: center; text-decoration: underline; font-size: 12px; }
        .revision-decisions { padding: .45rem .85rem; gap: .25rem .75rem; }
    }
</style>
