<script lang="ts">
    import { onMount } from 'svelte'
    import type { DocumentInfo } from '@weft/sync-engine'
    import { getAuthToken, libraryViewScope } from '$lib/auth'
    import { apiBase } from '$lib/settings'

    let { scope, target, documents, close }: {
        scope: string; target: DocumentInfo; documents: DocumentInfo[]; close: () => void
    } = $props()
    type Match = {
        doc: DocumentInfo
        checkpoint: string
        pages: { sourcePage: string; targetPage: string; sourceRevision: string }[]
    }
    let dialog: HTMLDialogElement
    let candidates = $state.raw<DocumentInfo[]>([])
    let checked = $state(0)
    let matches = $state<Match[]>([])
    let selected = $state<Match | null>(null)
    let busy = $state<'scanning' | 'copying' | null>(null)
    let message = $state('')
    let finished = $state(false)
    let targetUnavailable = $state(false)
    class ChangedPreview extends Error {}
    const controller = new AbortController()
    const active = () => !controller.signal.aborted && scope === libraryViewScope()

    onMount(() => {
        candidates = documents.filter(doc => doc.type === 'notebook' && doc.id !== target.id &&
            doc.pages.length === target.pages.length)
        dialog.showModal()
        void scan()
        return () => controller.abort()
    })

    async function request(source: string, checkpoint?: string) {
        const bearer = await getAuthToken()
        if (!active() || !bearer || libraryViewScope(bearer) !== scope) throw Error('Sign in again to recover shapes.')
        const response = await fetch(apiBase() + '/api/recovery/duplicate', {
            method: 'POST', headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
            body: JSON.stringify({ source, target: target.id, checkpoint }), redirect: 'error',
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]),
        })
        const result = await response.json().catch(() => null)
        if (!active()) throw Error('The selected account changed.')
        if (response.status === 409 && typeof result?.error === 'string') {
            if (!checkpoint && !result.targetUnavailable) return null
            targetUnavailable = result.targetUnavailable === true
            throw new ChangedPreview(result.error || 'The notebooks changed. Check again.')
        }
        if (!response.ok) throw Error(result?.error || `The relay could not check this notebook (HTTP ${response.status}).`)
        if (!result || typeof result !== 'object') throw Error('The relay did not return a recovery result.')
        return result
    }

    async function scan() {
        busy = 'scanning'
        message = ''
        try {
            const end = Math.min(checked + 8, candidates.length)
            while (active() && checked < end) {
                const doc = candidates[checked]!
                const preview = await request(doc.id)
                if (preview) {
                    if (preview.status !== 'preview' || !/^[a-f0-9]{64}$/.test(preview.checkpoint) ||
                        !Array.isArray(preview.pages) || preview.pages.length !== target.pages.length ||
                        !preview.pages.every((p: Match['pages'][number]) => p && typeof p.sourceRevision === 'string' &&
                            doc.pages.some(page => page.id === p.sourcePage) && target.pages.some(page => page.id === p.targetPage))
                    ) throw Error('Invalid relay preview.')
                    matches.push({ doc, checkpoint: preview.checkpoint, pages: preview.pages })
                }
                checked++
            }
        } catch (error) {
            if (active()) showError(error)
        } finally { busy = null }
    }

    function showError(error: unknown) {
        message = error instanceof Error ? error.message : 'The relay could not confirm the request.'
        if (error instanceof ChangedPreview) {
            matches = []
            checked = 0
            selected = null
        }
    }

    async function copy() {
        if (!selected || busy) return
        busy = 'copying'
        message = ''
        try {
            const receipt = await request(selected.doc.id, selected.checkpoint)
            if (receipt?.status !== 'applied') throw Error('Copy was not confirmed. Retry the same selection.')
            finished = true
        } catch (error) {
            if (active()) showError(error)
        } finally { busy = null }
    }
</script>

<dialog bind:this={dialog} oncancel={close} aria-labelledby="recover-title" class="library-dialog">
    <h2 id="recover-title" class="library-dialog-title">Recover shapes for “{target.name}”</h2>
    <div class="recovery-body">
        {#if finished}
            <p role="status">Editable shapes copied. You can open the duplicate.</p>
        {:else}
            <p>Choose the original notebook whose editable shapes you want to copy. Keep the duplicate closed until the copy finishes.</p>
            {#each matches as match (match.doc.id)}
                <label class="recovery-source">
                    <input type="radio" name="original" disabled={!!busy} checked={selected?.doc.id === match.doc.id}
                        onchange={() => (selected = match)} />
                    <span>{match.doc.name}<small>{match.doc.id}</small></span>
                </label>
            {/each}
            {#if selected}
                <details>
                    <summary>Page revisions to copy</summary>
                    {#each selected.pages as page}
                        <p>Page {selected.doc.pages.findIndex(p => p.id === page.sourcePage) + 1} → duplicate page {target.pages.findIndex(p => p.id === page.targetPage) + 1} · {page.sourceRevision}</p>
                    {/each}
                </details>
            {/if}
            <p role="status" class="recovery-status">
                {#if busy === 'copying'}Copying editable shapes…
                {:else if busy}Checking with the relay…
                {:else if !message && !matches.length && checked === candidates.length}No matching source with recoverable shapes was found.
                {:else}Checked {checked} of {candidates.length} possible originals.{/if}
            </p>
            {#if message}<p role="alert">{message}</p>{/if}
        {/if}
    </div>
    <footer class="library-dialog-footer">
        {#if !finished && !busy && !targetUnavailable && checked < candidates.length}
            <button type="button" class="library-dialog-button" onclick={scan}>{message ? 'Check again' : 'Check more notebooks'}</button>
        {/if}
        <button type="button" class="library-dialog-button" onclick={close}>Close</button>
        {#if selected && !finished}
            <button type="button" class="library-dialog-button primary" disabled={!!busy} onclick={copy}>Copy editable shapes</button>
        {/if}
    </footer>
</dialog>

<style>
    .recovery-body { display: grid; gap: 12px; padding: 0 18px 18px; color: var(--paper-secondary); overflow-wrap: anywhere; }
    .recovery-source {
        display: flex; align-items: center; gap: 12px; padding: 10px 12px;
        border: 1px solid var(--paper-line); border-radius: 4px; cursor: pointer;
    }
    .recovery-source:has(:checked) { border-color: var(--paper-accent); background: var(--paper-accent-surface); }
    .recovery-source input { accent-color: var(--paper-accent); }
    .recovery-source small { display: block; color: var(--paper-muted); font: 11px/1.5 var(--font-mono); }
    .recovery-status { color: var(--paper-muted); font-size: 13px; }
    [role='alert'] { color: var(--paper-danger); }
    summary { cursor: pointer; }
</style>
