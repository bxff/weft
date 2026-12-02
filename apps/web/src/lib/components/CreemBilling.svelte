<script lang="ts">
    import { onMount, tick } from 'svelte'
    import { getAuthToken, guardedBearer, guardedPageScope, watchGuardedPageScope, type GuardedPageScope } from '$lib/auth'

    type Period = 'month' | 'annual'
    type State = { plan: 'free'; checkout: boolean; pendingPeriod?: Period; manage: boolean } |
        { plan: 'plus'; period: Period; paidThrough: number; ending: boolean; manage: boolean }
    let { storage, onPlanChange }: {
        storage?: { scope: string; bytes: number; limit: number }
        onPlanChange?: () => void
    } = $props()

    let account: GuardedPageScope | undefined
    let billingState = $state<State>()
    let message = $state('')
    let busy = $state(false)
    let choosing = $state(false)
    let choice = $state<Period>('month')
    let upgradeButton = $state<HTMLButtonElement>()
    let firstChoice = $state<HTMLInputElement>()
    let life: AbortController
    let request: AbortController | undefined
    let generation = 0

    const currentStorage = $derived(billingState && storage && account?.key === storage.scope &&
        Number.isFinite(storage.bytes) && storage.bytes >= 0 && Number.isFinite(storage.limit) ? storage : undefined)
    const sizeFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
    const size = (bytes: number) => bytes >= 1024 ** 3
        ? `${sizeFormat.format(bytes / 1024 ** 3)} GB` : `${sizeFormat.format(bytes / 1024 ** 2)} MB`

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
                billingState = undefined
                choosing = false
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
            if (response.status === 404) { billingState = undefined; choosing = false; return }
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
                if (value.plan !== 'free' || !value.checkout || value.pendingPeriod) choosing = false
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

    async function showPlans() {
        choice = 'month'
        choosing = true
        await tick()
        firstChoice?.focus()
    }

    async function hidePlans() {
        choosing = false
        await tick()
        upgradeButton?.focus()
    }
</script>

{#if billingState || message}
    <section id="weft-plus-billing" class="plan-settings" aria-label="Weft+ billing" aria-busy={busy}>
        <div class="plan-header">
            <div class="plan-summary">
                <h3>Plan</h3>
                {#if billingState?.plan === 'free'}
                    <p class="plan-title">Free</p>
                {:else if billingState?.plan === 'plus'}
                    <p class="plan-title">Weft+<span>{' · '}{billingState.period === 'month' ? 'Monthly' : 'Annual'}</span></p>
                {/if}
                {#if billingState?.plan === 'plus'}
                    {@const date = new Date(billingState.paidThrough)}
                    {#if Number.isFinite(date.getTime())}
                        <p class="plan-detail">
                            {billingState.ending ? 'Your Plus access ends' : 'Current period ends'}
                            <time datetime={date.toISOString()}>{date.toLocaleDateString(undefined, { dateStyle: 'medium' })}</time>.
                        </p>
                    {/if}
                {:else if billingState?.pendingPeriod}
                    <p class="plan-detail">Your checkout is pending.</p>
                {/if}
            </div>

            {#if (billingState?.plan === 'free' && billingState.checkout && !choosing) || billingState?.manage}
                <div class="plan-actions header-actions">
                    {#if billingState?.plan === 'free' && billingState.checkout}
                        {#if billingState.pendingPeriod}
                            {@const pendingPeriod = billingState.pendingPeriod}
                            <button type="button" class="plan-action primary" disabled={busy} onclick={() => void call('checkout', pendingPeriod)}>
                                Resume checkout
                            </button>
                        {:else if !choosing}
                            <button type="button" class="plan-action primary" bind:this={upgradeButton} disabled={busy} onclick={() => void showPlans()}>
                                Upgrade to Weft+
                            </button>
                        {/if}
                    {/if}
                    {#if billingState?.manage}
                        <button type="button" class="plan-action" class:primary={billingState.plan === 'plus' || !billingState.checkout}
                            disabled={busy} onclick={() => void call('portal')}>
                            Manage subscription
                        </button>
                    {/if}
                </div>
            {/if}
        </div>

        {#if currentStorage}
            <div class="plan-storage">
                <div class="storage-label">
                    <span>PDFs &amp; books storage</span>
                    <span>{size(currentStorage.bytes)}{currentStorage.limit > 0 ? ` of ${size(currentStorage.limit)}` : ''} used</span>
                </div>
                {#if currentStorage.limit > 0}
                    <progress aria-label="PDFs and books storage used" max={currentStorage.limit}
                        value={Math.min(currentStorage.bytes, currentStorage.limit)}></progress>
                {/if}
            </div>
        {/if}

        {#if choosing && billingState?.plan === 'free' && billingState.checkout && !billingState.pendingPeriod}
            <form class="plan-chooser" onsubmit={(event) => { event.preventDefault(); void call('checkout', choice) }}>
                <fieldset disabled={busy}>
                    <legend>Choose a billing period</legend>
                    <div class="plan-options">
                        <label>
                            <input type="radio" name="weft-plus-period" value="month" bind:group={choice} bind:this={firstChoice} />
                            <span class="option-label">
                                <span>Monthly</span>
                                <span><strong>$3.99</strong><span class="option-unit">{' / month'}</span></span>
                            </span>
                        </label>
                        <label>
                            <input type="radio" name="weft-plus-period" value="annual" bind:group={choice} />
                            <span class="option-label">
                                <span>Annual</span>
                                <span><strong>$39.99</strong><span class="option-unit">{' / year'}</span></span>
                                <span class="option-unit">Billed upfront</span>
                            </span>
                        </label>
                    </div>
                </fieldset>
                <div class="chooser-footer">
                    <p class="plan-detail">Prices in USD. Checkout opens in Creem.</p>
                    <div class="plan-actions">
                        <button type="button" class="plan-action secondary" disabled={busy} onclick={() => void hidePlans()}>Cancel</button>
                        <button type="submit" class="plan-action primary" disabled={busy}>Continue to checkout</button>
                    </div>
                </div>
            </form>
        {/if}
        {#if message || (billingState?.plan === 'free' && billingState.pendingPeriod)}
            <div class="plan-feedback">
                {#if message}<p class="plan-error" role="alert">{message}</p>{/if}
                <button type="button" class="wf-link plan-action-text" disabled={busy} onclick={() => void call('status')}>
                    Refresh billing status
                </button>
            </div>
        {/if}
    </section>
{/if}

<style>
    .plan-settings {
        display: grid;
        gap: 1rem;
        margin-top: 1.125rem;
        padding: clamp(.875rem, 3vw, 1.25rem);
        border: 1px solid #343943;
        border-radius: .625rem;
        background: linear-gradient(145deg, #191c23, #111217 65%);
        color: var(--gray-d);
        font-size: .875rem;
    }

    .plan-header, .plan-actions, .storage-label, .chooser-footer {
        display: flex;
        flex-wrap: wrap;
        justify-content: space-between;
        align-items: center;
        column-gap: .85rem;
        row-gap: .65rem;
    }

    .plan-summary { min-width: 0; }
    .plan-summary h3, .plan-detail, .option-unit { color: var(--gray-b); font-size: .75rem; }
    .plan-title { color: var(--gray-f); font-size: 1.5rem; font-weight: 600; line-height: 1.27; }
    .plan-title span { color: #c1cce2; font-size: .875rem; font-weight: 500; }
    .plan-detail { margin-top: .25rem; line-height: 1.5; }
    .plan-detail time { color: var(--gray-e); }
    .plan-actions { justify-content: flex-end; }

    .plan-action, .plan-action-text { min-height: 2.75rem; }
    .plan-action {
        padding: .5rem .85rem;
        border: 1px solid #4b5363;
        border-radius: .375rem;
        color: #ebf0fc;
        font-weight: 550;
        cursor: pointer;
    }

    .plan-action:hover { background: #252d3a; }
    .plan-action.primary { border-color: #cfd9ed; background: #dbe6fc; color: #151e30; }
    .plan-action.primary:hover { background: #f1f6ff; }
    .plan-action.secondary { border-color: transparent; }
    .plan-action-text { color: #a8c7ff; text-align: left; cursor: pointer; }

    .plan-storage, .plan-chooser, .plan-feedback {
        padding-top: .85rem;
        border-top: 1px solid #343943;
    }

    .storage-label { align-items: baseline; row-gap: .25rem; font-size: .75rem; }
    .storage-label span + span { color: #c1cce2; }
    .plan-storage progress {
        display: block;
        width: 100%;
        height: .34rem;
        margin-top: .5rem;
        appearance: none;
        overflow: hidden;
        border: 0;
        border-radius: 1rem;
        background: #303847;
        accent-color: #a6bbef;
    }

    .plan-storage progress::-webkit-progress-bar { border-radius: inherit; background: #303847; }
    .plan-storage progress::-webkit-progress-value { border-radius: inherit; background: #a6bbef; }
    .plan-storage progress::-moz-progress-bar { border-radius: inherit; background: #a6bbef; }

    .plan-chooser legend { margin-bottom: .55rem; color: var(--gray-f); font-weight: 550; }
    .plan-options { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: .55rem; }
    .plan-options label {
        display: flex;
        align-items: flex-start;
        gap: .55rem;
        padding: .68rem;
        border: 1px solid #404759;
        border-radius: .375rem;
        background: #141821;
        cursor: pointer;
    }

    .plan-options label:hover { border-color: #73829e; }
    .plan-options label:has(input:checked) { border-color: #9cb5e9; background: #222a3b; }
    .plan-options label:has(input:focus-visible) { outline: 2px solid #a6bbef; outline-offset: 2px; }
    .plan-options input { flex: none; margin-top: .2em; accent-color: #a6bbef; }
    .option-label { display: grid; gap: .2rem; min-width: 0; }
    .option-label strong { color: var(--gray-f); font-size: 1.125rem; }
    .chooser-footer { margin-top: .7rem; }
    .chooser-footer .plan-detail { margin: 0; }

    button:focus-visible { outline: 2px solid #a6bbef; outline-offset: 3px; }
    button:disabled, fieldset:disabled label { opacity: .65; cursor: default; }
    .plan-error { color: #f3cd89; }

    @media (max-width: 420px) {
        .plan-options { grid-template-columns: minmax(0, 1fr); }
        .header-actions { width: 100%; }
        .header-actions .plan-action { flex: 1 1 auto; }
    }
</style>
