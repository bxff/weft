<script lang="ts">
    import { onMount } from 'svelte'
    import { connection, watchRelayChange } from '$lib/settings'
    import { hostedAccountRequest } from '$lib/auth'

    let enabled = $state(false)
    let busy = $state(false)
    let status = $state('')
    let error = $state('')

    onMount(() => {
        const controller = new AbortController()
        const relay = connection().cloudUrl
        watchRelayChange(() => { enabled = false; controller.abort() }, controller.signal)
        void fetch(relay + '/api/health', { signal: controller.signal }).then(async response => {
            if (!response.ok) return
            const health = await response.json()
            enabled = !controller.signal.aborted && connection().cloudUrl === relay &&
                health.authMode === 'clerk' && health.accountExport === true
        }).catch(() => {})
        return () => controller.abort()
    })

    async function download() {
        if (busy || !enabled) return
        busy = true
        error = status = ''
        try {
            const auth = await hostedAccountRequest()
            if (!auth) {
                error = 'The account or server changed. Please reopen Settings and try again.'
                return
            }
            const response = await fetch(auth.relay + '/api/account/export', {
                method: 'POST',
                headers: { authorization: 'Bearer ' + auth.token },
            })
            const result = await response.json().catch(() => ({}))
            if (!auth.stillCurrent() || !enabled) return
            if (response.ok && typeof result.ticket === 'string') {
                // Use a POST so the short-lived grant never reaches the URL.
                // The browser streams the attachment directly to disk.
                const form = document.createElement('form')
                form.action = auth.relay + '/api/account/export/download'
                form.method = 'POST'
                form.hidden = true
                const grant = document.createElement('input')
                grant.type = 'hidden'
                grant.name = 'ticket'
                grant.value = result.ticket
                form.append(grant)
                document.body.append(form)
                try { form.submit() } finally { form.remove() }
                status = 'Export started. If you cannot open the archive or it does not contain complete.json, try again.'
            } else if (response.status === 409 && result.error === 'export-missing-images') {
                error = 'Some images are missing from synced notebooks. Sync those notebooks again, then retry.'
            } else if (response.status === 409) {
                error = 'The relay is busy with another export. Try again shortly.'
            } else {
                error = 'Export could not start. Please try again.'
            }
        } catch {
            error = 'Export could not start. Please try again.'
        } finally {
            busy = false
        }
    }
</script>

{#if enabled}
    <div class="mt-5">
        <button class="wf-link cursor-pointer" onclick={() => void download()} disabled={busy}>
            Download synced notebooks
        </button>
        <p class="mt-2 text-[13px]" style="color: var(--gray-7)">
            Exports the visible synced library, including editable browser shapes, available source files, and synced templates. It does not include excluded or trashed notebooks, edit history, or tablet-only files.
        </p>
        {#if status}<p class="mt-2 text-[13px]" role="status">{status}</p>{/if}
        {#if error}<p class="mt-2 text-[13px]" role="alert">{error}</p>{/if}
    </div>
{/if}
