<script lang="ts">
    import { onMount } from 'svelte'
    import { Download, Trash2 } from '@lucide/svelte'
    import { connection, watchRelayChange } from '$lib/settings'
    import { guardedAccountEmail, guardedBearer, guardedPageScope, hostedAccountRequest, type GuardedPageScope } from '$lib/auth'

    let enabled = $state(false)
    let busy = $state(false)
    let status = $state('')
    let error = $state('')
    let canDelete = $state(false)
    let dialog = $state<HTMLDialogElement>()
    let confirmation = $state<{ scope: GuardedPageScope; email: string } | null>(null)
    let emailInput = $state('')
    let deleting = $state(false)
    let deletionMessage = $state('')
    let emailUnavailable = $state(false)

    const emailMatches = $derived(confirmation !== null &&
        emailInput.trim().toLowerCase() === confirmation.email.toLowerCase())

    function clearConfirmation() {
        confirmation = null
        emailInput = ''
    }

    function beginDeletion() {
        deletionMessage = ''
        clearConfirmation()
        const scope = guardedPageScope()
        const email = scope && guardedAccountEmail(scope)
        emailUnavailable = !email
        if (!scope || !email) return
        confirmation = { scope, email }
        dialog?.showModal()
    }

    async function deleteConfirmed() {
        if (deleting || !canDelete || !confirmation || !emailMatches) return
        deleting = true
        const { scope, email } = confirmation
        const current = () => canDelete && guardedAccountEmail(scope) === email
        try {
            const token = current() ? await guardedBearer(scope) : null
            if (!token || !current()) {
                deletionMessage = 'The account or server changed. Reopen the confirmation to try again.'
                return
            }
            const response = await fetch(scope.relay + '/api/account', {
                method: 'DELETE', redirect: 'error',
                headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
                body: JSON.stringify({ confirm: 'DELETE' }),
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
            clearConfirmation()
            dialog?.close()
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
    <div>
        <button type="button" class="wf-account-row" aria-labelledby="account-export-label"
            aria-describedby="account-export-description" onclick={() => void download()} disabled={busy}>
            <Download size={17} aria-hidden="true" />
            <span class="wf-account-row-copy">
                <span id="account-export-label">{busy ? 'Preparing download…' : 'Download synced notebooks'}</span>
                <span id="account-export-description" class="wf-account-description">
                    Includes browser edits, available source files, and templates. Skips On tablet,
                    Fetching, excluded and trashed items, and edit history.
                </span>
            </span>
        </button>
        {#if status}<p class="wf-account-feedback" role="status">{status}</p>{/if}
        {#if error}<p class="wf-account-feedback" role="alert">{error}</p>{/if}
    </div>
{/if}

{#if canDelete}
    <div>
        <button type="button" class="wf-account-row wf-account-row--danger" aria-haspopup="dialog" onclick={beginDeletion}>
            <Trash2 size={17} aria-hidden="true" />
            <span>Delete account</span>
        </button>
        {#if emailUnavailable}
            <p class="wf-account-feedback" role="status">
                We couldn’t verify an email for this account. You can <a class="wf-link" href="/privacy">request deletion by email</a>.
            </p>
        {/if}
        {#if deletionMessage}<p class="wf-account-feedback" role="status">{deletionMessage}</p>{/if}
    </div>
    <dialog bind:this={dialog} class="wf-dialog" aria-labelledby="account-delete-title" aria-describedby="account-delete-description"
        oncancel={(event) => { if (deleting) event.preventDefault() }}
        onclose={clearConfirmation}>
        <h3 id="account-delete-title">Delete your hosted account?</h3>
        <p id="account-delete-description">
            This permanently deletes your hosted account and synced notebooks. Copies on your tablet, in browsers,
            and in backups may remain.
        </p>
        <form onsubmit={(event) => { event.preventDefault(); void deleteConfirmed() }}>
            <label class="block">
                Enter your account email to confirm
                <input class="wf-dialog-input" type="email" bind:value={emailInput} disabled={deleting}
                    aria-describedby="account-delete-email" autocomplete="off" autocapitalize="off" spellcheck={false} />
                <span id="account-delete-email" class="wf-account-description mt-2 block">{confirmation?.email}</span>
            </label>
            <div class="wf-dialog-actions">
                <button type="button" class="wf-dialog-button" onclick={() => dialog?.close()} disabled={deleting}>Cancel</button>
                <button type="submit" class="wf-dialog-button wf-dialog-button--confirm" disabled={deleting || !emailMatches}>
                    {deleting ? 'Deleting account…' : 'Delete account'}
                </button>
            </div>
        </form>
    </dialog>
{/if}
