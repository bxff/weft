<script lang="ts">
    import { onMount } from 'svelte'
    import { connection, watchRelayChange } from '$lib/settings'
    import { guardedBearer, guardedPageScope, hostedAccountRequest } from '$lib/auth'

    let enabled = $state(false)
    let busy = $state(false)
    let status = $state('')
    let error = $state('')


    let canDelete = $state(false)
    let confirmationOwner = $state('')
    let phrase = $state('')
    let deleting = $state(false)
    let deletionMessage = $state('')
    function beginDeletion() {
        deletionMessage = ''
        phrase = ''
        confirmationOwner = guardedPageScope()?.key ?? ''
        if (!confirmationOwner) deletionMessage = 'Sign in again to confirm which account to delete.'
    }

    async function deleteConfirmed() {
        if (deleting || !canDelete || !confirmationOwner || phrase !== 'DELETE') return
        deleting = true
        const owner = confirmationOwner
        const current = () => canDelete && guardedPageScope()?.key === owner
        try {
            const scope = guardedPageScope()
            const token = scope?.key === owner && scope.clerkAccount ? await guardedBearer(scope) : null
            if (!scope || !token || !current()) {
                deletionMessage = 'The account or server changed. Reopen the confirmation to try again.'
                return
            }
            const response = await fetch(scope.relay + '/api/account', {
                method: 'DELETE', redirect: 'error',
                headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
                body: JSON.stringify({ confirm: phrase }),
            })
            if (!current()) return
            if (response.status === 202) deletionMessage = 'Deletion is in progress. You can close this page.'
            else if (response.status === 204) deletionMessage = 'Your hosted account has been deleted.'
            else if (response.status === 403) deletionMessage = 'Sign out and sign in again before confirming deletion.'
            else if (response.status === 409 && (await response.json().catch(() => ({}))).error === 'resolve-billing-before-deletion') {
                if (current()) deletionMessage = 'Resolve your Weft+ checkout or subscription in Billing before deleting. Contact support if it no longer appears.'
            } else deletionMessage = 'Deletion could not be confirmed. Please try again.'
        } catch {
            if (current()) deletionMessage = 'Deletion could not be confirmed. Please try again.'
        } finally {
            deleting = false
            confirmationOwner = phrase = ''
        }
    }

    onMount(() => {
        const controller = new AbortController()
        const relay = connection().cloudUrl
        watchRelayChange(() => { enabled = canDelete = false; controller.abort() }, controller.signal)
        void fetch(relay + '/api/health', { signal: controller.signal }).then(async response => {
            if (!response.ok) return
            const health = await response.json()
            if (controller.signal.aborted || connection().cloudUrl !== relay || health.authMode !== 'clerk') return
            enabled = health.accountExport === true
            canDelete = health.accountDeletion === true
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
    <div class="setting-row">
        <div>
            <h3 class="setting-label">Notebook export</h3>
            <p class="setting-detail">
                Download your synced library, including browser shapes, available files, and templates.
                Excludes trash, edit history, and unsynced files.
            </p>
            {#if status}<p class="setting-detail mt-2" role="status">{status}</p>{/if}
            {#if error}<p class="setting-detail mt-2" role="alert">{error}</p>{/if}
        </div>
        <button type="button" class="setting-action" onclick={() => void download()} disabled={busy}>
            Download synced notebooks
        </button>
    </div>
{/if}

{#if canDelete}
    <div class="setting-row">
        {#if confirmationOwner}
            <div class="col-span-full">
                <label class="block text-[14px]">
                    Permanently delete your hosted account and synced notebooks? Copies on your tablet, in browsers,
                    and in backups may remain. Type DELETE to confirm.
                    <input aria-label="Type DELETE to confirm" class="mt-2 block border p-1" bind:value={phrase} disabled={deleting} autocomplete="off" />
                </label>
                <div class="mt-2 flex gap-4">
                    <button class="setting-action" onclick={() => void deleteConfirmed()} disabled={deleting || phrase !== 'DELETE'}>
                        Delete account
                    </button>
                    <button class="setting-action" onclick={() => { confirmationOwner = phrase = '' }} disabled={deleting}>Cancel</button>
                </div>
            </div>
        {:else}
            <div>
                <h3 class="setting-label">Account deletion</h3>
                <p class="setting-detail">Permanently delete your hosted account and synced notebooks.</p>
            </div>
            <button type="button" class="setting-action" onclick={beginDeletion}>Delete account…</button>
        {/if}
        {#if deletionMessage}<p class="setting-detail col-span-full" role="status">{deletionMessage}</p>{/if}
    </div>
{/if}
