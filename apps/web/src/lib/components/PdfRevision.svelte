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
    let dialog: HTMLDialogElement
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
        dialog.showModal()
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

<dialog bind:this={dialog} oncancel={(e) => { if (busy && preview) e.preventDefault(); else close() }}
    aria-labelledby="revision-title" class="m-auto max-h-[90vh] w-[min(52rem,94vw)] overflow-y-auto border border-gray-5 bg-[var(--gray-0)] p-6 text-sm text-gray-b backdrop:bg-black/70">
    <h2 id="revision-title" class="text-lg text-gray-f">Carry notes into {file.name}</h2>
    {#if preview}
        <p class="mt-3">{preview.matches.length - unmatched.length} of {preview.matches.length} original pages have an exact, unique match.</p>
        {#if !showAll && unmatched.length < preview.matches.length}
            <button class="wf-link mt-2" disabled={busy} onclick={() => {
                showAll = true
                if (!oldPdf && preview) openComparison(preview)
                selectOld(0)
            }}>Review all pages</button>
        {/if}
        {#if reviewPages.length}
            <p class="my-2">Compare the pages below. Choose a destination to copy a page’s notes at their original positions.</p>
            <div class="my-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
                <section>
                    <label>Original page in {original.name}
                        <select class="my-2 block w-full border p-1" value={reviewing}
                            onchange={e => selectOld(Number(e.currentTarget.value))} disabled={busy}>
                            {#each reviewPages as i}<option value={i}>{i + 1} · {choices[i] == null ? 'Skip' : 'Carry to page ' + (choices[i]! + 1)}</option>{/each}
                        </select>
                    </label>
                    {#if oldIndex !== null && oldPdf}
                        <RevisionPage document={oldPdf} index={oldIndex} label="Original PDF page" status={(index, state) => left = { index, state }} />
                    {:else}<p>Notebook page without a source PDF page.</p>{/if}
                    <a class="wf-link mt-2 inline-block" target="_blank" rel="noopener" href={'/app/' + original.id + '/' + preview.pageIds[reviewing]}>Open original with handwriting ↗</a>
                </section>
                <section>
                    <label>Page in {file.name}
                        <select class="my-2 block w-full border p-1" bind:value={candidate} disabled={busy}>
                            {#each Array(preview.pageCount) as _, i}<option value={i}>{i + 1}</option>{/each}
                        </select>
                    </label>
                    {#if newPdf}<RevisionPage document={newPdf} index={candidate} label="Revised PDF page" status={(index, state) => right = { index, state }} />{/if}
                </section>
            </div>
            <div class="flex flex-wrap items-center gap-3">
                <button class="wf-link" disabled={busy || !reviewedPair || preview.unavailable[reviewing] || occupied || choices[reviewing] === candidate || (preview.matches[reviewing] != null && preview.matches[reviewing] !== candidate)}
                    onclick={() => choices[reviewing] = candidate}>Carry notes to page {candidate + 1}</button>
                <button class="wf-link" disabled={busy || choices[reviewing] == null} onclick={() => choices[reviewing] = null}>Skip original page {reviewing + 1}</button>
                {#if preview.unavailable[reviewing]}<span>Weft cannot copy the native notes on this page. Sync the original and compare again, or leave this page out.</span>
                {:else if occupied}<span>This destination already has a match.</span>{/if}
            </div>
        {/if}
        <p class="mt-5">The new draft will carry notes from {choices.filter(v => v !== null).length} pages. The original stays in your library.</p>
    {/if}
    {#if busy}<p class="my-3" role="status">{preview ? 'Saving the new draft…' : 'Comparing PDF pages…'}</p>{/if}
    {#if message}<p role="alert" class="my-3">{message}</p>{/if}
    <div class="mt-4 flex gap-4">
        {#if preview}<button class="wf-link" disabled={busy} onclick={save}>Save new draft</button>{/if}
        {#if message || previewFailed}<button class="wf-link" disabled={busy} onclick={compare}>Compare again</button>{/if}
        <button class="wf-nav" disabled={busy && preview !== null} onclick={close}>Cancel</button>
    </div>
</dialog>
