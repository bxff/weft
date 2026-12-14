<script lang="ts">
    import { clearBrowserAccess } from '$lib/trusted-browser'
    import { onMount } from 'svelte'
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
    let deletionAccepted = $state(false)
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
        if (deleting || deletionAccepted || !canDelete || !confirmation || !emailMatches) return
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
            if (response.status === 202 || response.status === 204) {
                const result = response.status === 202 ? 'Deletion is in progress.' : 'Your hosted account has been deleted.'
                const cleared = await clearBrowserAccess(scope.key, true).then(() => true, () => false)
                if (!current()) return
                deletionAccepted = true
                deletionMessage = result
                if (!cleared) deletionMessage += ' We couldn’t remove this browser’s saved access. Clear site data for Weft on this browser.'
                else if (response.status === 202) deletionMessage += ' You can close this page.'
                return
            }
            if (!current()) return
            if (response.status === 403) deletionMessage = 'Sign out and sign in again before confirming deletion.'
            else if (response.status === 409 && (await response.json().catch(() => null))?.error === 'resolve-billing-before-deletion')
                deletionMessage = 'Check your plan in Settings. You can delete your account once any pending checkout or paid term has ended.'
            else deletionMessage = 'Deletion could not be confirmed. Please try again.'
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
        const close = () => { enabled = canDelete = false; controller.abort() }
        watchRelayChange(close, controller.signal)
        void fetch(relay + '/api/health', { signal: controller.signal }).then(async response => {
            if (!response.ok) return
            const health = await response.json()
            if (controller.signal.aborted || connection().cloudUrl !== relay || health.authMode !== 'clerk') return
            enabled = health.accountExport === true
            canDelete = health.accountDeletion === true
        }).catch(() => {})
        return close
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
                status = 'Export started.'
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

{#if enabled || canDelete}
    <div>
        <div class="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            {#if enabled}
                <button type="button" class="wf-link cursor-pointer text-[14px] disabled:cursor-default disabled:opacity-60"
                    onclick={() => void download()} disabled={busy}>
                    {busy ? 'Preparing export…' : 'Export'}
                </button>
            {/if}
            {#if canDelete && !deletionAccepted}
                <button type="button" class="wf-link cursor-pointer text-[14px]" style="color: var(--red)"
                    aria-haspopup="dialog" onclick={beginDeletion}>
                    Delete account
                </button>
            {/if}
        </div>
        {#if enabled}
            <p class="wf-account-description">
                Before you export, save the matching .weft-key file from
                <a class="wf-link" href="/settings">Settings</a> → Advanced recovery → Save recovery key.
                Files that never left your tablet won’t be in the export.
            </p>
        {/if}
        {#if enabled && status}<p class="wf-account-feedback" role="status">{status}</p>{/if}
        {#if enabled && error}<p class="wf-account-feedback" role="alert">{error}</p>{/if}
        {#if canDelete && emailUnavailable}
            <p class="wf-account-feedback" role="status">
                We couldn’t verify an email for this account. You can <a class="wf-link" href="/privacy">request deletion by email</a>.
            </p>
        {/if}
        {#if canDelete && deletionMessage}<p class="wf-account-feedback" role="status">{deletionMessage}</p>{/if}
    </div>
{/if}

{#if canDelete}
    <dialog bind:this={dialog} class="wf-dialog" aria-labelledby="account-delete-title" aria-describedby="account-delete-description"
        oncancel={(event) => { if (deleting) event.preventDefault() }}
        onclose={clearConfirmation}>
        <h3 id="account-delete-title">Delete your hosted account?</h3>
        <p id="account-delete-description">
            This permanently deletes your hosted account, synced notebooks and the key saved in this browser.
            Keep the .weft-key file for each export. A recovery code alone can’t open it.
            Copies on your tablet, in other browsers and in backups may remain.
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
