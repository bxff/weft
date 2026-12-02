<script lang="ts">
    import { onMount } from 'svelte'
    import { getAuthToken, guardedBearer, guardedPageScope, watchGuardedPageScope, type GuardedPageScope } from '$lib/auth'

    type Period = 'month' | 'annual'
    type State = { plan: 'free'; checkout: boolean; pendingPeriod?: Period; manage: boolean } |
        { plan: 'plus'; period: Period; paidThrough: number; ending: boolean; manage: boolean }

    let account: GuardedPageScope | undefined
    let billingState = $state<State>()
    let message = $state('')
    let busy = $state(false)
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
            if (response.status === 404) { billingState = undefined; return }
            if (response.status === 409 && operation === 'checkout') {
                message = 'An existing checkout or subscription is still being processed. Refresh billing status before trying again.'
                return
            }
            if (!response.ok) throw new Error()
            const value = await response.json()
            if (mine !== generation || !current(scope)) return
            if (operation === 'status') billingState = value
            else {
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
</script>

{#if billingState || message}
    <section id="weft-plus-billing" class="billing-card" aria-label="Weft+ billing" aria-busy={busy}>
        <header class="billing-heading">
            <div>
                <p class="eyebrow">Subscription</p>
                <h3>{billingState?.plan === 'free' ? 'Weft' : 'Weft+'}</h3>
            </div>
            {#if billingState?.plan === 'plus'}
                <span class:ending={billingState.ending} class="status">
                    {billingState.ending ? 'Ends this period' : 'Active'}
                </span>
            {:else if billingState?.plan === 'free'}
                <span class="status" class:ending={!!billingState.pendingPeriod}>
                    {billingState.pendingPeriod ? 'Checkout pending' : 'Free plan'}
                </span>
            {/if}
        </header>

        {#if billingState?.plan === 'plus'}
            {@const paidThrough = new Date(billingState.paidThrough)}
            <dl class="details">
                <div>
                    <dt>Billing</dt>
                    <dd>{billingState.period === 'month' ? 'Monthly' : 'Annual'}</dd>
                </div>
                {#if Number.isFinite(paidThrough.getTime())}
                    <div>
                        <dt>{billingState.ending ? 'Your Plus access ends' : 'Current period ends'}</dt>
                        <dd><time datetime={paidThrough.toISOString()}>{paidThrough.toLocaleDateString(undefined, { dateStyle: 'medium' })}</time></dd>
                    </div>
                {/if}
            </dl>
            {#if billingState.ending}
                <p class="muted">You can keep using Weft+ until the end of this period.</p>
            {/if}
        {:else if billingState?.plan === 'free'}
            <p class="muted">You’re on Free. No card is required.</p>
            {#if billingState.checkout && billingState.pendingPeriod}
                {@const pendingPeriod = billingState.pendingPeriod}
                <p class="muted">Your {pendingPeriod === 'month' ? 'monthly' : 'annual'} Weft+ checkout hasn’t finished.</p>
                <div class="actions">
                    <button type="button" class="wf-cta prominent" disabled={busy} onclick={() => void call('checkout', pendingPeriod)}>
                        Resume checkout
                    </button>
                </div>
            {:else if billingState.checkout}
                <div class="offers">
                    <button type="button" class="offer" aria-label="Choose $3.99 monthly" disabled={busy} onclick={() => void call('checkout', 'month')}>
                        <span>Monthly</span>
                        <strong>$3.99 <small>/ month</small></strong>
                    </button>
                    <button type="button" class="offer" aria-label="Choose $39.99 annually" disabled={busy} onclick={() => void call('checkout', 'annual')}>
                        <span>Annual</span>
                        <strong>$39.99 <small>/ year</small></strong>
                    </button>
                </div>
                <p class="fine-print">Prices in USD. Annual billing is paid upfront.</p>
            {/if}
        {/if}

        {#if message}<p class="billing-message" role="alert">{message}</p>{/if}
        <div class="actions">
            {#if billingState?.manage}
                <button type="button" class="wf-cta prominent" disabled={busy} onclick={() => void call('portal')}>
                    Manage subscription
                </button>
            {/if}
            <button type="button" class="refresh" disabled={busy} onclick={() => void call('status')}>Refresh billing status</button>
        </div>
    </section>
{/if}

<style>
    .billing-card {
        display: grid;
        gap: 1rem;
        width: min(100%, 39rem);
        margin-top: 1.25rem;
        padding: clamp(1rem, 3vw, 1.5rem);
        color: var(--gray-e);
        background: var(--gray-1);
        border: 1px solid var(--gray-4);
        border-radius: .625rem;
        font-size: .875rem;
    }
    .billing-heading, .actions {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: .5rem 1rem;
    }
    .billing-heading { justify-content: space-between; }
    .billing-heading h3 { margin-top: .25rem; font-size: 1.5rem; line-height: 1.15; font-weight: 650; }
    .eyebrow, .muted, .fine-print, dt { color: var(--gray-b); }
    .eyebrow, .fine-print, dt { font-size: .8125rem; }
    .status {
        padding: .2rem .55rem;
        border: 1px solid var(--gray-5);
        border-radius: 999px;
        white-space: nowrap;
        font-size: .75rem;
    }
    .status.ending { border-color: var(--yellow); color: var(--yellow); }
    .details, .offers { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr)); gap: .75rem; }
    .details {
        margin: 0;
        padding: .85rem 0;
        border-block: 1px solid var(--gray-3);
    }
    dd { margin: .2rem 0 0; font-weight: 550; }
    .offer {
        display: grid;
        gap: .3rem;
        padding: .65rem .8rem;
        border: 1px solid var(--gray-5);
        border-radius: .375rem;
        background: var(--gray-2);
        text-align: left;
    }
    .offer span, .offer small { color: var(--gray-c); font-size: .8125rem; font-weight: 400; }
    .offer strong { font-size: 1rem; font-weight: 650; }
    .offer:hover:not(:disabled) { border-color: var(--blue); }
    .prominent, .refresh, .offer { min-height: 2.75rem; cursor: pointer; }
    .prominent { border-color: var(--blue); border-radius: .375rem; background: var(--blue); color: var(--black); font-weight: 650; }
    .prominent:hover:not(:disabled) { background: color-mix(in srgb, var(--blue), white 18%); }
    .refresh { color: var(--blue); text-align: left; }
    .refresh:hover:not(:disabled) { text-decoration: underline; text-underline-offset: .2em; }
    button:focus-visible { outline: 2px solid var(--blue); outline-offset: 3px; }
    button:disabled { opacity: .65; cursor: default; }
    .billing-message { color: var(--yellow); }
</style>
