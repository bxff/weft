<script lang="ts">
    import { onMount } from 'svelte'
    import type { PDFDocumentLoadingTask, PDFDocumentProxy } from 'pdfjs-dist'
    import type { DocumentInfo } from '@weft/sync-engine'
    import { importName, importSession } from '$lib/document-import'
    import RevisionPage from './RevisionPage.svelte'

    let { scope, original, file, close, saved }: {
        scope: string; original: DocumentInfo; file: File; close: () => void; saved: () => void
    } = $props()
    type Preview = {
        token: string; matches: (number | null)[]; pageCount: number; pageIds: string[]
        oldSourceSha256: string; oldIndices: (number | null)[]; unavailable: boolean[]
    }
    let title: HTMLHeadingElement
    let session: ReturnType<typeof importSession>
    let preview = $state.raw<Preview | null>(null)
    let choices = $state<(number | null)[]>([])
    let showAll = $state(false)
    let reviewing = $state(0)
    let candidate = $state(0)
    let busy = $state(false)
    let message = $state('')
    let oldPdf = $state.raw<Promise<PDFDocumentProxy> | null>(null)
    let newPdf = $state.raw<Promise<PDFDocumentProxy> | null>(null)
    type PageStatus = { index: number; state: 'loading' | 'ready' | 'error' }
    let left = $state.raw<PageStatus | null>(null)
    let right = $state.raw<PageStatus | null>(null)
    const oldIndex = $derived(preview?.oldIndices[reviewing] ?? null)
    const reviewedPair = $derived(right?.state === 'ready' && right.index === candidate &&
        (oldIndex === null || (left?.state === 'ready' && left.index === oldIndex)))
    const previewFailed = $derived(right?.state === 'error' || (oldIndex !== null && left?.state === 'error'))
    const tasks: PDFDocumentLoadingTask[] = []
    const unmatched = $derived(preview?.matches.flatMap((m, i) => m === null ? [i] : []) ?? [])
    const reviewPages = $derived(showAll && preview ? preview.pageIds.map((_, i) => i) : unmatched)
    const occupied = $derived(choices.some((n, i) => n === candidate && i !== reviewing))
    const path = $derived('/api/documents/' + encodeURIComponent(original.id))

    onMount(() => {
        session = importSession(scope)
        const previous = document.activeElement
        title.focus()
        void compare()
        return () => {
            if (previous instanceof HTMLElement && previous.isConnected && title.closest('section')?.contains(document.activeElement)) previous.focus()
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
        candidate = choices[index] ?? preview?.matches[index] ?? 0
        if (choices[index] == null && preview && preview.matches[index] == null) {
            const firstFree = Array.from({ length: preview.pageCount }, (_, i) => i).find(i => !choices.includes(i))
            candidate = firstFree ?? 0
        }
    }

    function openComparison(data: Preview) {
        oldPdf = openPdf(originalBytes(data.oldSourceSha256))
        newPdf = openPdf(file.arrayBuffer())
        // Inserted notebook pages have no old PDF canvas to observe its promise.
        void oldPdf.catch(() => {})
        void newPdf.catch(() => {})
    }

    async function compare() {
        busy = true
        message = ''
        preview = null
        showAll = false
        left = right = null
        oldPdf = newPdf = null
        for (const task of tasks.splice(0)) void task.destroy().catch(() => {})
        try {
            const response = await session.request(path + '/revision/preview', { method: 'POST', body: file })
            const data: Preview = await response.json()
            if (!session.current()) return
            if (!Array.isArray(data.pageIds) || data.pageIds.length !== original.pages.length ||
                !data.pageIds.every((id, i) => id === original.pages[i].id) ||
                data.matches.length !== data.pageIds.length || data.oldIndices.length !== data.pageIds.length) {
                throw Error('The original page list changed. Close this review and reopen it from the library.')
            }
            choices = [...data.matches]
            preview = data
            const first = data.matches.indexOf(null)
            if (first !== -1) {
                selectOld(first)
                openComparison(data)
            }
        } catch (error) { if (session.current()) message = error instanceof Error ? error.message : 'Comparison failed.' }
        finally { busy = false }
    }

    async function save() {
        if (!preview || busy) return
        busy = true
        message = ''
        try {
            const params = new URLSearchParams({ name: importName(file), token: preview.token })
            const form = new FormData()
            form.set('pdf', file)
            form.set('choices', JSON.stringify(choices))
            const response = await session.request(path + '/revision?' + params, { method: 'POST', body: form })
            const receipt = await response.json()
            if (!receipt?.id) throw Error('The relay did not confirm the new draft.')
            if (session.current()) saved()
        } catch (error) { if (session.current()) message = error instanceof Error ? error.message : 'Saving failed.' }
        finally { busy = false }
    }
</script>

<section aria-labelledby="revision-title" class="border-b border-gray-2 py-4 text-[13px] text-gray-b">
    <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 bind:this={title} tabindex="-1" id="revision-title" class="text-base text-gray-f outline-none">{file.name}</h2>
        <div class="flex items-baseline gap-4">
            {#if preview}<button class="wf-link" disabled={busy} onclick={save}>{busy ? 'Saving…' : 'Save new draft'}</button>{/if}
            <button class="wf-nav" disabled={busy && preview !== null} onclick={close}>Cancel</button>
        </div>
    </div>
    {#if preview}
        <p class="mt-1 text-gray-7">
            {preview.matches.length - unmatched.length} of {preview.matches.length} pages matched in {original.name}.
            {#if !reviewPages.length}The original stays in your library.{/if}
            {#if !showAll && unmatched.length < preview.matches.length}
                <button class="wf-nav underline" disabled={busy} onclick={() => {
                    showAll = true
                    if (!oldPdf && preview) openComparison(preview)
                    selectOld(0)
                }}>View all pages</button>
            {/if}
        </p>
        {#if reviewPages.length}
            <div class="mt-4 grid max-w-4xl grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                    <div class="mb-2 flex flex-wrap items-baseline gap-2">
                        <label for="original-revision-page">Original</label>
                        <select id="original-revision-page" aria-label={'Original page in ' + original.name} class="border border-gray-3 bg-gray-0 px-2 py-1" value={reviewing}
                            onchange={e => selectOld(Number(e.currentTarget.value))} disabled={busy}>
                            {#each reviewPages as i}<option value={i}>Page {i + 1}</option>{/each}
                        </select>
                        <a class="wf-nav ml-auto" target="_blank" rel="noopener" href={'/app/' + original.id + '/' + preview.pageIds[reviewing]}>View ink ↗</a>
                    </div>
                    {#if oldIndex !== null && oldPdf}
                        <RevisionPage document={oldPdf} index={oldIndex} label="Original PDF page" status={(index, state) => left = { index, state }} />
                    {:else}<p>Notebook page without a PDF background.</p>{/if}
                </div>
                <div>
                    <div class="mb-2 flex flex-wrap items-baseline gap-2">
                        <label for="new-revision-page">Revision</label>
                        <select id="new-revision-page" aria-label={'Page in ' + file.name} class="border border-gray-3 bg-gray-0 px-2 py-1" bind:value={candidate} disabled={busy}>
                            {#each Array(preview.pageCount) as _, i}<option value={i}>Page {i + 1}</option>{/each}
                        </select>
                    </div>
                    {#if newPdf}<RevisionPage document={newPdf} index={candidate} label="Revised PDF page" status={(index, state) => right = { index, state }} />{/if}
                </div>
            </div>
            <div class="mt-3 flex flex-wrap items-baseline gap-x-4 gap-y-1">
                <span class="text-gray-7" role="status">{choices[reviewing] == null ? 'Page ' + (reviewing + 1) + ' is skipped.' : 'Notes from page ' + (reviewing + 1) + ' will carry to page ' + (choices[reviewing]! + 1) + '.'}</span>
                {#if preview.unavailable[reviewing]}<span>Sync the original to make its notes available.</span>
                {:else if occupied}<span>Another page uses this destination.</span>
                {:else if choices[reviewing] !== candidate && (preview.matches[reviewing] == null || preview.matches[reviewing] === candidate)}
                    <button class="wf-link" disabled={busy || !reviewedPair} onclick={() => choices[reviewing] = candidate}>Carry notes to page {candidate + 1}</button>
                {/if}
                {#if choices[reviewing] != null}<button class="wf-nav" disabled={busy} onclick={() => choices[reviewing] = null}>Skip page</button>{/if}
            </div>
        {/if}
    {:else if busy}<p class="mt-1 text-gray-7" role="status">Comparing with {original.name}…</p>{/if}
    {#if message}<p role="alert" class="mt-2">{message}</p>{/if}
    {#if message || previewFailed}<button class="wf-link mt-2" disabled={busy} onclick={compare}>Compare again</button>{/if}
</section>
