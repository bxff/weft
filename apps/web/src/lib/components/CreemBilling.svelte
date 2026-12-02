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
    <section class="mt-5 space-y-2 text-[14px]" aria-label="Weft+ billing">
        <h3 class="font-medium">Weft+ billing</h3>
        {#if billingState?.plan === 'plus'}
            <p>Weft+ · {billingState.period === 'month' ? 'Monthly' : 'Annual'}</p>
            <p>{billingState.ending ? 'Your Plus access ends' : 'Your current billing period ends'}
                {new Date(billingState.paidThrough).toLocaleDateString(undefined, { dateStyle: 'medium' })}.</p>
        {:else if billingState?.plan === 'free'}
            <p>You’re on Free. No card is required.</p>
            {#if billingState.checkout}
                {#if billingState.pendingPeriod}
                    <button class="wf-link" disabled={busy} onclick={() => void call('checkout', billingState?.plan === 'free' ? billingState.pendingPeriod : undefined)}>Resume checkout →</button>
                {:else}
                    <div class="flex flex-wrap gap-x-4 gap-y-1">
                        <button class="wf-link" disabled={busy} onclick={() => void call('checkout', 'month')}>$3.99 monthly →</button>
                        <button class="wf-link" disabled={busy} onclick={() => void call('checkout', 'annual')}>$39.99 annually →</button>
                    </div>
                    <p>Prices in USD. Annual billing is paid upfront.</p>
                {/if}
            {/if}
        {/if}
        {#if billingState?.manage}
            <button class="wf-link block" disabled={busy} onclick={() => void call('portal')}>Manage subscription in Creem →</button>
        {/if}
        {#if message}<p role="alert">{message}</p>{/if}
        <button class="wf-link block" disabled={busy} onclick={() => void call('status')}>Refresh billing status</button>
    </section>
{/if}
