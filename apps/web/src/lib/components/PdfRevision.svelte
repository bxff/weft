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

<div class="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[11px] leading-5 text-gray-9">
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
    class="m-auto max-h-[92dvh] w-[min(50rem,96vw)] overflow-y-auto rounded-[var(--radius)] border border-gray-3 bg-gray-0 p-0 text-[13px] text-gray-b backdrop:bg-black/70">
    {#if opened}
        <header class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 border-b border-gray-2 px-4 py-3 sm:px-5">
            <h2 id="revision-title" class="text-[15px] text-gray-f">Review handwriting</h2>
            <div class="flex items-baseline gap-4 text-[12px]">
                <span class="text-gray-9" role="status">
                    {#if busy === 'comparing'}Comparing pages…{:else if preview}{remaining ? pages(remaining) + ' left' : 'Ready to save'}{/if}
                </span>
                <button class="wf-nav" aria-label="Close review" disabled={busy === 'saving'} onclick={() => dialog.close()}>Close</button>
            </div>
        </header>
        {#if preview && unmatched.length}
            <div class="revision-pair">
                <div class="min-w-0">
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
                    {:else if oldIndex === null}
                        <p class="text-gray-9">Notebook page</p>
                        <a class="wf-nav underline" target="_blank" rel="noopener" href={inkHref}>Open handwriting ↗</a>
                    {/if}
                </div>
                <div class="min-w-0">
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
                    {/if}
                    <div class="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-[12px]">
                        {#if preview.unavailable[reviewing]}<p>Sync this page to make its handwriting available.</p>
                        {:else if occupied}<p>Another original page uses this destination.</p>
                        {:else if candidate !== null && choices[reviewing] !== candidate}
                            <button class="wf-link" disabled={!!busy || !ready} onclick={() => decide(candidate)}>Carry notes to page {candidate + 1}</button>
                        {/if}
                        {#if choices[reviewing] === null}<span class="text-gray-9">Page skipped</span>
                        {:else}
                            {#if choices[reviewing] !== undefined}<span class="text-gray-9">Carrying to page {choices[reviewing]! + 1}</span>{/if}
                            <button class="wf-nav underline" disabled={!!busy} onclick={() => decide(null)}>Skip page</button>
                        {/if}
                    </div>
                </div>
            </div>
        {/if}
        {#if message}<p role="alert" class="mx-4 mb-3 sm:mx-5">{message}</p>{/if}
        {#if (preview && !remaining) || remaining > 1 || message || previewFailed}
        <footer class="flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-gray-2 px-4 py-3 sm:px-5">
            {#if preview && !remaining}
                <button class="wf-link" disabled={!!busy} onclick={save}>{busy === 'saving' ? 'Saving…' : 'Save new draft'}</button>
            {:else if remaining > 1}
                <button class="wf-nav underline" disabled={!!busy} onclick={() => choices = choices.map(n => n === undefined ? null : n)}>Skip remaining pages</button>
            {/if}
            {#if message || previewFailed}<button class="wf-link" disabled={!!busy} onclick={compare}>Compare again</button>{/if}
        </footer>
        {/if}
    {/if}
</dialog>

<style>
    .revision-pair {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 1.25rem;
        padding: 1rem 1.25rem;
    }
    .page-control { display: flex; align-items: baseline; flex-wrap: wrap; gap: .5rem; margin: .25rem 0 .65rem; font-size: 12px; color: var(--gray-9); }
    .page-control select { max-width: 100%; padding: .15rem .35rem; border: 1px solid var(--gray-3); border-radius: var(--radius); background: var(--gray-0); color: var(--gray-b); }
    @media (max-width: 35rem) {
        .revision-pair { grid-template-columns: minmax(0, 1fr); padding: .75rem 1rem; gap: 1rem; }
    }
</style>
