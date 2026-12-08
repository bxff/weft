<script lang="ts">
    import { onMount, tick } from 'svelte'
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

{#snippet paymentTerms()}
    <p class="plan-detail">
        Creem is the merchant of record.
        <a class="wf-link" href="/terms" target="_blank" rel="noopener noreferrer">Hosted Terms</a>,
        <a class="wf-link" href="/privacy" target="_blank" rel="noopener noreferrer">Privacy Notice</a>,
        and <a class="wf-link" href="https://www.creem.io/buyer-terms" target="_blank" rel="noopener noreferrer">Creem Buyer Terms</a>.
    </p>
{/snippet}

{#if billingState || message}
    <section id="weft-plus-billing" class="plan-settings" aria-label="Weft+ billing" aria-busy={busy}>
        <div class="plan-row">
            <div>
                <div class="plan-name">
                    <h3>Plan</h3>
                    {#if billingState?.plan === 'free'}
                        <p>Free</p>
                    {:else if billingState?.plan === 'plus'}
                        <p>Weft+ · {billingState.period === 'month' ? 'Monthly' : 'Annual'}</p>
                    {/if}
                </div>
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

            {#if billingState?.plan === 'free' && billingState.checkout}
                {#if billingState.pendingPeriod}
                    {@const pendingPeriod = billingState.pendingPeriod}
                    <button type="button" class="wf-cta plan-action" disabled={busy} onclick={() => void call('checkout', pendingPeriod)}>
                        Resume checkout
                    </button>
                {:else if !choosing}
                    <button type="button" class="wf-cta plan-action" bind:this={upgradeButton} disabled={busy} onclick={() => void showPlans()}>
                        Upgrade to Weft+
                    </button>
                {/if}
            {/if}
            {#if billingState?.manage}
                <button type="button" class="wf-cta plan-action" disabled={busy} onclick={() => void call('portal')}>
                    Manage subscription
                </button>
            {/if}
        </div>

        {#if billingState?.plan === 'free' && billingState.checkout && billingState.pendingPeriod}
            {@render paymentTerms()}
        {/if}

        {#if choosing && billingState?.plan === 'free' && billingState.checkout && !billingState.pendingPeriod}
            <form class="plan-chooser" onsubmit={(event) => { event.preventDefault(); void call('checkout', choice) }}>
                <fieldset disabled={busy}>
                    <legend>Choose a billing period</legend>
                    <label>
                        <input type="radio" name="weft-plus-period" value="month" bind:group={choice} bind:this={firstChoice} />
                        <span>Monthly · $3.99/month</span>
                    </label>
                    <label>
                        <input type="radio" name="weft-plus-period" value="annual" bind:group={choice} />
                        <span>Annual · $39.99/year, billed upfront</span>
                    </label>
                </fieldset>
                <p class="plan-detail">Prices in USD.</p>
                {@render paymentTerms()}
                <div class="plan-actions">
                    <button type="submit" class="wf-cta plan-action" disabled={busy}>Continue to checkout</button>
                    <button type="button" class="wf-link plan-action-text" disabled={busy} onclick={() => void hidePlans()}>Cancel</button>
                </div>
            </form>
        {/if}
        {#if message}<p class="plan-error" role="alert">{message}</p>{/if}
        {#if message || (billingState?.plan === 'free' && billingState.pendingPeriod)}
            <button type="button" class="wf-link plan-action-text" disabled={busy} onclick={() => void call('status')}>Refresh billing status</button>
        {/if}
    </section>
{/if}

<style>
    .plan-settings {
        max-width: 36rem;
        margin-top: 1.5rem;
        padding-top: .85rem;
        border-top: 1px solid var(--gray-3);
        font-size: .875rem;
    }
    .plan-row, .plan-actions, .plan-name {
        display: flex;
        flex-wrap: wrap;
        align-items: baseline;
        gap: .5rem 1rem;
    }
    .plan-row { justify-content: space-between; align-items: center; }
    .plan-name h3 { font-weight: 600; color: var(--gray-f); }
    .plan-name p { color: var(--gray-d); }
    .plan-detail { margin-top: .35rem; color: var(--gray-b); }
    .plan-action, .plan-action-text { min-height: 2.75rem; }
    .plan-action-text { text-align: left; cursor: pointer; }
    .plan-chooser { margin-top: .75rem; }
    .plan-chooser legend { margin-bottom: .3rem; font-weight: 550; color: var(--gray-f); }
    .plan-chooser label { display: flex; align-items: center; gap: .6rem; min-height: 2.75rem; cursor: pointer; }
    .plan-chooser input { flex: none; accent-color: var(--blue); }
    .plan-actions { margin-top: .65rem; }
    button:focus-visible, input:focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; }
    button:disabled { opacity: .65; cursor: default; }
    .plan-error { margin-top: .6rem; color: var(--yellow); }
</style>
