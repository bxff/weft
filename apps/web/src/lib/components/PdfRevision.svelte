<script lang="ts">
    import { onMount } from 'svelte'
    import type { Library } from '../../../../../device/revisions/client'
    import Editor from '../Editor.svelte'
    import type { NotebookPage } from '../tldraw/controller'
    import type { Access } from '../keys'
    import { inspectPdf, paintPage } from '../pdf-render'
    import { renderRequest } from '../render-request'

    let { library, access, original, file, close }: {
        library: Library; access: Access; file?: File | undefined; original: { id: string; name: string; parent: string }; close: () => void
    } = $props()
    type Pdf = NonNullable<Awaited<ReturnType<typeof inspectPdf>>>
    let stop: AbortController | undefined
    const copyId = crypto.randomUUID()
    let dialog: HTMLDialogElement
    let comparing = $state('')
    let saving = $state(false)
    let error = $state('')
    let selectedFile = $state.raw<File>()
    let review = $state.raw<Awaited<ReturnType<typeof compare>>>()
    let choices = $state<(number | null | undefined)[]>([])
    let index = $state(0)
    let name = $state('')
    const destination = $derived(choices[index])
    const missing = $derived(choices.filter(n => n === undefined).length)
    const selected = $derived(choices.filter(n => n != null))
    const duplicate = $derived(new Set(selected).size !== selected.length)
    let originalPreview = $state.raw<Promise<{ id: string; notebook: NotebookPage }>>()
    let revisedPreview = $state.raw<ReturnType<typeof preview>>()

    $effect(() => {
        const run = review
        const page = run?.marked[index]?.id
        originalPreview = undefined
        if (!run || !page) return
        const request = renderRequest(run.signal, async signal => ({ id: page, notebook: await annotated(run, page, signal) }))
        originalPreview = request.promise
        return request.cancel
    })
    $effect(() => {
        const run = review
        const page = destination
        revisedPreview = undefined
        if (!run || page == null) return
        const request = renderRequest(run.signal, signal => preview(run.next, page, signal))
        revisedPreview = request.promise
        return request.cancel
    })

    onMount(() => {
        const mounted = dialog
        mounted.showModal()
        if (file) void choose(file)
        return () => { stop?.abort(); mounted.close() }
    })

    async function preview(doc: Pdf, i: number, signal: AbortSignal, compare = false) {
        signal.throwIfAborted()
        const page = await doc.pdf.getPage(i + 1)
        try {
            signal.throwIfAborted()
            const paper = await paintPage(page, signal, true)
            // PDF.js assigns a different font name to each document. Compare
            // the extracted text itself, including details lost at preview size.
            if (!compare || paper.blank) return { ...paper, key: undefined }
            const text = (await page.getTextContent()).items.map(t => 'str' in t ? t.str : '')
            return { ...paper, key: JSON.stringify([page.view, page.userUnit, page.rotate, text]) + paper.data }
        } finally { page.cleanup() }
    }

    // Render one leaf at a time. Blank or repeated pages need a decision.
    async function unique(doc: Pdf, signal: AbortSignal) {
        const keys: (string | undefined)[] = []
        for (let i = 0; i < doc.count; i++) {
            signal.throwIfAborted()
            if (doc.count > 32) comparing = `Comparing page ${i + 1} of ${doc.count}…`
            const { key } = await preview(doc, i, signal, true)
            keys.push(key ? String(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key)))) : undefined)
        }
        return keys.map(k => k && keys.indexOf(k) === keys.lastIndexOf(k) ? k : undefined)
    }

    async function compare(file: File, signal: AbortSignal) {
        if (!/\.pdf$/i.test(file.name) || file.size > 128 * 1024 * 1024) throw Error()
        const { book, library: scope } = await library.open(original.id, 'online', signal)
        signal.addEventListener('abort', () => book.close(), { once: true })
        // Closing now hands the upload to the Library. A review started
        // immediately afterwards must include those last local annotations.
        // An overlapping background receipt can empty the queue while this
        // instance still sees an older head. Refresh before pinning either way.
        await book.syncEditor(undefined, signal)
        const tip = book.head(scope)
        if (!tip) throw Error('Missing original PDF')
        const pages = await book.pdfPages(tip)
        const old = await inspectPdf(() => book.read(tip, 'pdf'), signal, true)
        const next = await inspectPdf(file, signal, true)
        if (!old || !next) throw Error()
        const marked = pages.map((p, position) => ({ ...p, position })).filter(p => p.marked)
        let matches: (string | undefined)[][] = []
        if (marked.some(p => p.fileIndex !== null)) {
            try { matches = [await unique(old, signal), await unique(next, signal)] }
            catch { signal.throwIfAborted() }
        }
        choices = marked.map(({ fileIndex: n }) => {
            if (!matches.length || n === null || pages.filter(p => p.fileIndex === n).length !== 1) return
            const key = matches[0]![n]
            if (!key) return
            const match = matches[1]!.indexOf(key)
            return match < 0 ? undefined : match
        })
        const title = file.name.slice(0, -4).trim()
        name ||= title && title !== original.name ? title : original.name + ' (revised)'
        return { old, next, file, tip, pages, marked, book, signal }
    }

    // The history viewer reads the same pinned native page and assets we copy.
    async function annotated({ old, book, tip }: NonNullable<typeof review>, id: string, signal: AbortSignal): Promise<NotebookPage> {
        signal.throwIfAborted()
        const journal = await book.editorPage(id, tip)
        signal.throwIfAborted()
        const n = journal.source?.fileIndex
        const paper = n != null ? await preview(old, n, signal) : undefined
        signal.throwIfAborted()
        return { preview: 'fit', journal, paper, current: () => !signal.aborted,
            asset: name => book.read(tip, id + '/' + name), status() {} }
    }

    async function choose(file?: File) {
        if (!file || comparing || saving) return
        stop?.abort()
        stop = new AbortController()
        selectedFile = file
        comparing = 'Checking PDF pages…'
        review = undefined
        error = ''
        index = 0
        try { review = await compare(file, AbortSignal.any([access.signal, stop.signal])) }
        catch {
            stop.abort()
            error = 'Check the original is synced and the new PDF is readable, up to 128 MiB and 650 pages.'
        } finally { comparing = '' }
    }

    async function save() {
        if (!review || missing || duplicate || saving || !name.trim()) return
        const { next, file, tip, pages, marked } = review
        const destinations = pages.map((): number | null => null)
        marked.forEach(({ position }, i) => destinations[position] = choices[i]!)
        saving = true
        error = ''
        try {
            await library.importPdf(name.trim(), original.parent, copyId, file, next.count, next.landscape,
                { source: original.id, revision: tip, destinations })
            if (access.current()) close()
        } catch (cause) {
            error = (cause as { status?: number })?.status === 507 ? 'There isn’t enough storage for this import.'
                : 'Couldn’t confirm the new PDF. Retry or reopen the review if the original changed.'
        } finally { saving = false }
    }
</script>

<dialog bind:this={dialog} class="wf-dialog wf-library-dialog text-sm" aria-labelledby="revise" style:width={review?.marked.length ? 'min(50rem, 95vw)' : undefined}
    oncancel={e => { e.preventDefault(); if (!saving) close() }}>
    <h3 id="revise">Revise PDF</h3>
    <p class="my-3 break-words">Copy notes from “{original.name}”. The original stays in your library.</p>
    {#if review}
        <label>New PDF name<input class="wf-dialog-input" bind:value={name} disabled={saving} maxlength="256" /></label>
        {#if review.marked.length}
            <p class="my-3">Check where each page’s notes will go. They’ll stay in the same position.</p>
            <div class="wf-notebook grid grid-cols-2 gap-3 [--preview:min(20rem,56vw)]">
                <label>Original page
                    <select class="wf-dialog-input" bind:value={index} disabled={saving}>
                        {#each review.marked as row, i}
                            <option value={i}>{row.position + 1}{row.fileIndex === null ? ' · Inserted' : ''}{choices[i] === undefined ? ' · Review' : ''}</option>
                        {/each}
                    </select>
                </label>
                <label>New page
                    <select class="wf-dialog-input" bind:value={choices[index]} disabled={saving}>
                        <option value={undefined} disabled>Choose…</option>
                        <option value={null}>Skip</option>
                        {#each Array(review.next.count) as _, i}<option value={i}>{i + 1}</option>{/each}
                    </select>
                </label>
                <div class="h-(--preview) bg-gray-2 [contain:paint]" aria-label="Original with notes">
                    {#if originalPreview}
                    {#await originalPreview}Loading…
                    {:then result}<Editor docId={original.id} pageId={result.id} notebook={result.notebook} />
                    {:catch}Preview unavailable{/await}
                    {/if}
                </div>
                <div class="wf-editor-surface grid h-(--preview) justify-items-center items-start overflow-hidden p-4">
                    {#if revisedPreview}
                        {#await revisedPreview}Loading…
                        {:then image}<img class="wf-editor-paper max-h-[calc(var(--preview)-2rem)] max-w-full" src={image.data} alt="New background" />
                        {:catch}Preview unavailable{/await}
                    {/if}
                </div>
            </div>
            <p role="status">{selected.length} to copy · {missing} to review</p>
            {#if missing && destination !== undefined}
                <button class="wf-link" disabled={saving} onclick={() => index = choices.indexOf(undefined)}>Next to review</button>
            {/if}
            {#if missing > 1}
                <button class="wf-link" disabled={saving} onclick={() => choices = choices.map(n => n === undefined ? null : n)}>Skip remaining pages</button>
            {/if}
            {#if duplicate}<p role="alert">Choose a different destination for each page.</p>{/if}
        {:else}
            <p>No synced pages have notes to copy.</p>
        {/if}
    {:else if comparing}
        <p role="status">{comparing}</p>
    {:else}
        <label class="mt-3 block">New PDF<input type="file" accept=".pdf" class="wf-dialog-input" onchange={e => choose(e.currentTarget.files?.[0])} /></label>
    {/if}
    {#if error}<p class="mt-2 text-red" role="alert">{error}</p>{/if}
    <div class="wf-dialog-actions">
        {#if selectedFile && !comparing}
            <button class="wf-link" disabled={saving} onclick={() => choose(selectedFile)}>Compare again</button>
        {/if}
        <button class="wf-dialog-button" disabled={saving} onclick={close}>Cancel</button>
        {#if review}
            <button class="wf-dialog-button wf-library-dialog-primary" disabled={saving || duplicate || !!missing || !name.trim()} onclick={save}>
                {saving ? 'Saving…' : 'Save new PDF'}
            </button>
        {/if}
    </div>
</dialog>
