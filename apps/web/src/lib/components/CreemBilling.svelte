<script lang="ts">
    import { onMount } from 'svelte'
    import { getAuthToken, guardedBearer, guardedPageScope, watchGuardedPageScope, type GuardedPageScope } from '$lib/auth'

    type Period = 'month' | 'annual'
    type State = { plan: 'free'; checkout: boolean; pendingPeriod?: Period; manage: boolean } |
        { plan: 'plus'; period: Period; paidThrough: number; ending: boolean; manage: boolean }
    let { onPlanChange }: { onPlanChange?: () => void } = $props()

    let account: GuardedPageScope | undefined
    let billingState = $state<State>()
    let message = $state('')
    let busy = $state(false)
    let choosing = $state(false)
    let choice = $state<Period>('month')
    let dialog = $state<HTMLDialogElement>()
    let upgradeButton = $state<HTMLButtonElement>()
    let firstChoice = $state<HTMLInputElement>()
    let life: AbortController
    let request: AbortController | undefined
    let generation = 0

    const trustedRelay = () => (import.meta.env.PUBLIC_CLOUD_URL || window.location.origin).trim().replace(/\/$/, '')
    const current = (scope: GuardedPageScope) => !life.signal.aborted && scope.relay === trustedRelay() &&
        guardedPageScope()?.key === scope.key

    onMount(() => {
        life = new AbortController()
        watchGuardedPageScope(() => {
            if (account && !current(account)) {
                request?.abort()
                generation++
                busy = false
                account = undefined
                closePlans()
                billingState = undefined
                message = ''
                if (guardedPageScope()) void call('status')
            }
        }, life.signal)
        void call('status')
        return () => { life.abort(); request?.abort() }
    })

    async function call(operation: 'status' | 'checkout' | 'portal', period?: Period) {
        if (busy) return
        const previous = guardedPageScope()
        if (operation !== 'status' && (!account || previous?.key !== account.key || !current(account))) return
        if (previous && previous.relay !== trustedRelay()) return
        const mine = ++generation
        busy = true
        message = ''
        try {
            await getAuthToken()
            const scope = guardedPageScope()
            if (mine !== generation || !scope?.clerkAccount || !current(scope) || (previous && previous.key !== scope.key)) return
            account = scope
            const token = await guardedBearer(scope)
            if (mine !== generation || !token || !current(scope)) return
            request = new AbortController()
            const response = await fetch(scope.relay + '/api/account/creem/' + operation, {
                method: 'POST',
                headers: { authorization: 'Bearer ' + token, ...(period ? { 'content-type': 'application/json' } : {}) },
                ...(period ? { body: JSON.stringify({ period }) } : {}),
                signal: AbortSignal.any([life.signal, request.signal, AbortSignal.timeout(15_000)]),
                redirect: 'error',
            })
            if (mine !== generation || !current(scope)) return
            if (response.status === 404) { closePlans(); billingState = undefined; return }
            if (response.status === 409 && operation === 'checkout') {
                message = 'An existing checkout or subscription is still being processed. Refresh billing status before trying again.'
                return
            }
            if (!response.ok) throw new Error()
            const value = await response.json()
            if (mine !== generation || !current(scope)) return
            if (operation === 'status') {
                const planChanged = billingState && billingState.plan !== value.plan
                billingState = value
                if (value.plan !== 'free' || !value.checkout || value.pendingPeriod) closePlans()
                if (planChanged) onPlanChange?.()
            } else {
                const url = new URL(value.url)
                if (!['https://creem.io', 'https://www.creem.io', 'https://checkout.creem.io',
                    'https://test-checkout.creem.io', 'https://portal.creem.io'].includes(url.origin) ||
                    url.username || url.password) throw new Error()
                window.location.assign(url.href)
            }
        } catch {
            if (mine === generation && account && current(account)) message = 'Billing is temporarily unavailable. Try refreshing.'
        } finally {
            if (mine === generation) { busy = false; request = undefined }
        }
    }

    function showPlans() {
        choice = 'month'
        choosing = true
        dialog?.showModal()
        firstChoice?.focus()
    }

    function closePlans() {
        if (!dialog?.open) return
        choosing = false
        dialog.close()
        upgradeButton?.focus()
    }
</script>

{#snippet billingFeedback()}
    {#if message}<p class="billing-error" role="alert">{message}</p>{/if}
    <button type="button" class="wf-link cursor-pointer" disabled={busy} onclick={() => void call('status')}>
        Refresh billing status
    </button>
{/snippet}

{#if billingState || message}
    <section id="weft-plus-billing" class="setting-row compact-row" aria-label="Weft+ billing">
        <div>
            <h3 class="setting-label">Membership</h3>
            {#if billingState?.plan === 'free'}
                <p class="setting-detail">Free</p>
                {#if billingState.pendingPeriod}
                    <p class="setting-detail">Your checkout is pending.</p>
                {/if}
            {:else if billingState?.plan === 'plus'}
                <p class="setting-detail">Weft+ ({billingState.period === 'month' ? 'monthly' : 'annual'})</p>
                {@const date = new Date(billingState.paidThrough)}
                {#if Number.isFinite(date.getTime())}
                    <p class="setting-detail">
                        {billingState.ending ? 'Your Plus access ends' : 'Current period ends'}
                        <time datetime={date.toISOString()}>{date.toLocaleDateString(undefined, { dateStyle: 'medium' })}</time>.
                    </p>
                {/if}
            {/if}
        </div>
        {#if (billingState?.plan === 'free' && billingState.checkout) || billingState?.manage}
            <div class="membership-actions">
                {#if billingState?.plan === 'free' && billingState.checkout}
                    {#if billingState.pendingPeriod}
                        {@const pendingPeriod = billingState.pendingPeriod}
                        <button type="button" class="setting-action" disabled={busy} onclick={() => void call('checkout', pendingPeriod)}>
                            Resume checkout
                        </button>
                    {:else}
                        <button type="button" class="setting-action" aria-haspopup="dialog" bind:this={upgradeButton} disabled={busy} onclick={showPlans}>
                            Upgrade to Weft+
                        </button>
                    {/if}
                {/if}
                {#if billingState?.manage}
                    <button type="button" class="setting-action" disabled={busy} onclick={() => void call('portal')}>
                        Manage subscription
                    </button>
                {/if}
            </div>
        {/if}
        {#if !choosing && (message || (billingState?.plan === 'free' && billingState.pendingPeriod))}
            <div class="billing-feedback">{@render billingFeedback()}</div>
        {/if}

        <dialog class="billing-dialog" bind:this={dialog} aria-labelledby="billing-dialog-title"
            oncancel={(event) => { event.preventDefault(); if (!busy) closePlans() }}>
            <h2 id="billing-dialog-title">Upgrade to Weft+</h2>
            <form onsubmit={(event) => { event.preventDefault(); void call('checkout', choice) }}>
                <fieldset disabled={busy}>
                    <legend>Choose a billing period</legend>
                    <div class="billing-options">
                        <label>
                            <input type="radio" name="weft-plus-period" value="month" bind:group={choice} bind:this={firstChoice} />
                            <span>Monthly</span>
                            <span class="billing-price"><strong>$3.99</strong> / month</span>
                        </label>
                        <label>
                            <input type="radio" name="weft-plus-period" value="annual" bind:group={choice} />
                            <span>Annual <small>Billed upfront</small></span>
                            <span class="billing-price"><strong>$39.99</strong> / year</span>
                        </label>
                    </div>
                </fieldset>
                <p class="checkout-note">Prices in USD. Checkout opens in Creem.</p>
                {#if choosing && message}
                    <div class="billing-feedback">{@render billingFeedback()}</div>
                {/if}
                <div class="dialog-actions">
                    <button type="button" class="dialog-button cancel" disabled={busy} onclick={closePlans}>Cancel</button>
                    <button type="submit" class="dialog-button checkout" disabled={busy}>
                        {busy ? 'Please wait…' : 'Continue to checkout'}
                    </button>
                </div>
            </form>
        </dialog>
    </section>
{/if}

<style>
    .membership-actions {
        display: flex;
        flex-wrap: wrap;
        gap: .5rem;
    }

    .billing-feedback {
        grid-column: 1 / -1;
        font-size: .8125rem;
        line-height: 1.55;
    }

    .billing-error {
        margin-bottom: .25rem;
        color: var(--yellow);
    }

    .billing-dialog {
        position: fixed;
        inset: 0;
        width: min(28rem, calc(100% - 2rem));
        max-height: calc(100% - 2rem);
        margin: auto;
        padding: clamp(1rem, 5vw, 1.5rem);
        overflow: auto;
        border: 1px solid var(--gray-4);
        border-radius: .65rem;
        background: var(--gray-1);
        color: var(--gray-e);
        box-shadow: 0 .75rem 3rem rgb(0 0 0 / 55%);
        font-size: .875rem;
        line-height: 1.5;
    }

    .billing-dialog::backdrop {
        background: rgb(0 0 0 / 72%);
    }

    h2 {
        color: var(--gray-f);
        font-size: 1.25rem;
        font-weight: 600;
    }

    fieldset {
        min-width: 0;
        margin-top: .35rem;
    }

    legend, .billing-price, small, .checkout-note {
        color: var(--gray-a);
        font-size: .8125rem;
    }

    .billing-options {
        display: grid;
        gap: .5rem;
        margin-top: .875rem;
    }

    .billing-options label {
        display: grid;
        grid-template-columns: auto minmax(0, 1fr) auto;
        align-items: center;
        gap: .5rem;
        min-height: 3.25rem;
        padding: .5rem .75rem;
        border: 1px solid var(--gray-3);
        border-radius: .375rem;
        cursor: pointer;
    }

    .billing-options label:hover {
        border-color: var(--gray-5);
    }

    .billing-options label:has(input:checked) {
        border-color: #52627a;
        background: #1a2330;
    }

    .billing-options label:has(input:focus-visible), .dialog-button:focus-visible {
        outline: 2px solid var(--blue);
        outline-offset: 2px;
    }

    .billing-options input {
        accent-color: var(--blue);
        cursor: inherit;
    }

    small {
        display: block;
        font-size: .75rem;
    }

    .billing-price {
        text-align: right;
    }

    .billing-price strong {
        color: var(--gray-f);
        font-size: .9375rem;
        font-weight: 600;
    }

    .checkout-note {
        margin: .7rem 0 .9rem;
    }

    .dialog-actions {
        display: flex;
        flex-wrap: wrap;
        justify-content: flex-end;
        gap: .5rem;
        margin-top: 1rem;
    }

    .dialog-button {
        padding: .5rem .7rem;
        border: 1px solid transparent;
        border-radius: .3rem;
        font-size: .8125rem;
        line-height: 1.35;
        cursor: pointer;
    }

    .cancel {
        color: var(--gray-c);
    }

    .cancel:hover:not(:disabled) {
        background: var(--gray-2);
    }

    .checkout {
        border-color: #465d7e;
        background: #314765;
        color: var(--gray-f);
        font-weight: 600;
    }

    .checkout:hover:not(:disabled) {
        background: #3c5373;
    }

    button:disabled, fieldset:disabled {
        opacity: .55;
        cursor: default;
    }

    fieldset:disabled label {
        cursor: default;
    }
</style>
