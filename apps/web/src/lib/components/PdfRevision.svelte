<script lang="ts">
    import { onMount } from 'svelte'
    import type { Library } from '../../../../../device/revisions/client'
    import type { Access } from '../keys'
    import { inspectPdf, paintPage } from '../pdf-render'

    let { library, access, original, close }: {
        library: Library; access: Access; original: { id: string; name: string; parent: string }; close: () => void
    } = $props()
    type Pdf = NonNullable<Awaited<ReturnType<typeof inspectPdf>>>
    const stop = new AbortController()
    const { signal } = stop
    let dialog: HTMLDialogElement
    let comparing = $state(false)
    let saving = $state(false)
    let error = $state('')
    let review = $state.raw<Awaited<ReturnType<typeof compare>>>()
    let choices = $state<(number | null | undefined)[]>([])
    let index = $state(0)
    let name = $state('')
    const destination = $derived(choices[index])
    const missing = $derived(choices.filter(n => n === undefined).length)
    const selected = $derived(choices.filter(n => n != null))
    const duplicate = $derived(new Set(selected).size !== selected.length)

    onMount(() => {
        access.signal.addEventListener('abort', () => stop.abort(), { signal })
        const mounted = dialog
        mounted.showModal()
        return () => { stop.abort(); mounted.close() }
    })

    async function preview(doc: Pdf, i: number) {
        const page = await doc.pdf.getPage(i + 1)
        signal.throwIfAborted()
        const image = await paintPage(page, signal, true)
        page.cleanup()
        return { ...image, key: JSON.stringify([page.view, page.userUnit, page.rotate]) + image.data }
    }

    // Keep only hashes during comparison. Previews can suggest a match
    // but cannot prove that the underlying PDF objects are identical.
    async function unique(doc: Pdf) {
        const keys: string[] = []
        for (let i = 0; i < doc.count; i++) {
            signal.throwIfAborted()
            const image = await preview(doc, i)
            const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(image.key))
            keys.push(String(new Uint8Array(hash)))
        }
        return keys.map(k => k && keys.indexOf(k) === keys.lastIndexOf(k) ? k : undefined)
    }

    async function compare(file: File) {
        if (!/\.pdf$/i.test(file.name) || file.size > 128 * 1024 * 1024) throw Error()
        const { book, tip } = await library.open(original.id, 'online', signal)
        try {
            const pages = await book.pdfPages(tip)
            const old = await inspectPdf(() => book.read(tip, 'pdf'), signal, true)
            const next = await inspectPdf(file, signal, true)
            if (!old || !next) throw Error()
            const marked = pages.map((p, position) => ({ ...p, position })).filter(p => p.marked)
            const matches = marked.length && old.count + next.count <= 64
                ? await Promise.all([unique(old), unique(next)]).catch(() => undefined) : undefined
            choices = marked.map(({ fileIndex: n }) => {
                if (!matches || n === null || pages.filter(p => p.fileIndex === n).length !== 1) return
                const key = matches[0][n]
                if (!key) return
                const match = matches[1].indexOf(key)
                return match < 0 ? undefined : match
            })
            const title = file.name.slice(0, -4).trim()
            name = title && title !== original.name ? title : original.name + ' (revised)'
            return { old, next, file, tip, pages, marked, document: crypto.randomUUID() }
        } finally { book.close() }
    }

    async function choose(file?: File) {
        if (!file || comparing) return
        comparing = true
        try { review = await compare(file) }
        catch { error = 'Check the original is synced and the new PDF is readable, up to 128 MiB and 650 pages.' }
        finally { comparing = false }
    }

    async function save() {
        if (!review || missing || duplicate || saving || !name.trim()) return
        const { next, file, tip, document, pages, marked } = review
        const destinations = pages.map((): number | null => null)
        marked.forEach(({ position }, i) => destinations[position] = choices[i]!)
        saving = true
        error = ''
        try {
            await library.importPdf(name.trim(), original.parent, document, file, next.count, next.landscape,
                { source: original.id, revision: tip, destinations })
            if (access.current()) close()
        } catch (cause) {
            error = (cause as { status?: number })?.status === 507 ? 'There isn’t enough storage for this import.'
                : 'Couldn’t confirm the new PDF. Retry or reopen the review if the original changed.'
        } finally { saving = false }
    }
</script>

<dialog bind:this={dialog} class="wf-dialog wf-library-dialog text-sm" aria-labelledby="revise"
    oncancel={e => { e.preventDefault(); if (!saving) close() }}>
    <h3 id="revise">Revise PDF</h3>
    <p class="break-words">Keep “{original.name}” and copy its synced notes to a new PDF.</p>
    {#if review}
        <label>New PDF name<input class="wf-dialog-input" bind:value={name} disabled={saving} maxlength="256" /></label>
        {#if review.marked.length}
            {@const current = review.marked[index]!}
            <p class="my-3">Check suggested matches against the page previews. Notes keep their original positions.</p>
            <div class="grid grid-cols-2 gap-3">
                <label>Original page
                    <select class="wf-dialog-input" bind:value={index} disabled={saving}>
                        {#each review.marked as row, i}
                            <option value={i}>{row.position + 1}{choices[i] === undefined ? ' · Review' : ''}</option>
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
                {#each [review.old, review.next] as doc, side}
                    {@const n = side ? destination : current.fileIndex}
                    <div class="grid h-44 place-items-center overflow-hidden bg-gray-2">
                        {#if n != null}
                            {#await preview(doc, n)}Loading…
                            {:then image}<img class="max-h-44 max-w-full" src={image.data} alt={side ? 'New background' : 'Original background'} />
                            {:catch}Preview unavailable{/await}
                        {:else if !side}Inserted page{/if}
                    </div>
                {/each}
            </div>
            <p role="status">{selected.length} to copy · {missing} to review</p>
            {#if missing && destination !== undefined}
                <button class="wf-link" disabled={saving} onclick={() => index = choices.indexOf(undefined)}>Next to review</button>
            {/if}
            {#if duplicate}<p role="alert">Choose a different destination for each page.</p>{/if}
        {:else}
            <p>No synced pages have notes to copy.</p>
        {/if}
    {:else if comparing}
        <p role="status">Checking PDF pages…</p>
    {:else if !error}
        <label class="mt-3 block">New PDF<input type="file" accept=".pdf" class="wf-dialog-input" onchange={e => choose(e.currentTarget.files?.[0])} /></label>
    {/if}
    {#if error}<p class="mt-2 text-red" role="alert">{error}</p>{/if}
    <div class="wf-dialog-actions">
        <button class="wf-dialog-button" onclick={access.lock}>Lock</button>
        <button class="wf-dialog-button" disabled={saving} onclick={close}>Cancel</button>
        {#if review}
            <button class="wf-dialog-button wf-library-dialog-primary" disabled={saving || duplicate || !!missing || !name.trim()} onclick={save}>
                {saving ? 'Saving…' : 'Save new PDF'}
            </button>
        {/if}
    </div>
</dialog>
