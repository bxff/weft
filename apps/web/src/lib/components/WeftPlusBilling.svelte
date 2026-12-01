<script lang="ts">
    import { onMount } from 'svelte'
    import { clerkEnabled, ensureClerk, getAuthToken, guardedBearer, guardedPageScope, watchGuardedPageScope, type GuardedPageScope } from '$lib/auth'

    type BillingState = { plan: 'free'; checkout?: boolean } | {
        plan: 'plus'; period: 'month' | 'annual'; paidThrough: number; ending: boolean
    }

    let subscription = $state<BillingState | null>(null)
    let message = $state('')
    let busy = $state(false)
    let node = $state<HTMLDivElement>()
    let unmount: (() => void) | undefined
    let lifetime: AbortController
    let owner: GuardedPageScope | null = null

    const isCurrent = (scope: GuardedPageScope) => !lifetime.signal.aborted && guardedPageScope()?.key === scope.key

    function removeCheckout() {
        unmount?.()
        unmount = undefined
    }

    onMount(() => {
        lifetime = new AbortController()
        watchGuardedPageScope(() => {
            if (owner && !isCurrent(owner)) {
                removeCheckout()
                owner = null
                subscription = null
                message = ''
            }
        }, lifetime.signal)
        void update()
        return () => {
            lifetime.abort()
            removeCheckout()
        }
    })

    async function update(cancel = false) {
        if (busy || !clerkEnabled()) return
        busy = true
        removeCheckout()
        message = ''
        const previous = guardedPageScope()
        try {
            await getAuthToken()
            const scope = guardedPageScope()
            if (!scope?.clerkAccount || !isCurrent(scope) || (previous && previous.key !== scope.key)) return
            if (cancel && owner?.key !== scope.key) return
            owner = scope
            const token = await guardedBearer(scope)
            if (!token || !isCurrent(scope)) return
            const operation = cancel ? 'cancel' : 'status'
            const response = await fetch(scope.relay + '/api/account/billing/' + operation, {
                method: 'POST',
                headers: { authorization: 'Bearer ' + token },
                signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]),
            })
            if (!isCurrent(scope)) return
            if (response.status === 404) {
                subscription = null
                return
            }
            if (!response.ok) throw new Error()
            const value: BillingState = await response.json()
            if (!isCurrent(scope)) return
            subscription = value
            if (cancel && value.plan === 'plus' && !value.ending) {
                message = 'Cancellation has not been confirmed. Refresh your billing status before trying again.'
            }
        } catch {
            if (!owner || !isCurrent(owner)) return
            if (cancel) message = 'Cancellation has not been confirmed. Refresh your billing status before trying again.'
            else {
                subscription = null
                message = 'Billing status is unavailable. Try again in a moment.'
            }
        } finally {
            busy = false
        }
    }

    async function checkout() {
        const scope = owner
        if (busy || !scope || !isCurrent(scope) || subscription?.plan !== 'free' || !subscription.checkout || unmount) return
        busy = true
        message = ''
        try {
            const clerk = await ensureClerk()
            if (!isCurrent(scope)) return
            if (!clerk?.mountPricingTable || !clerk.unmountPricingTable ||
                'clerk:' + clerk.user?.id !== scope.owner || !clerk.session?.id) throw new Error()
            const target = node
            if (!target) throw new Error()
            const unmountPricingTable = clerk.unmountPricingTable.bind(clerk)
            unmount = () => unmountPricingTable(target)
            clerk.mountPricingTable(target, { newSubscriptionRedirectUrl: '/settings' })
        } catch {
            removeCheckout()
            if (isCurrent(scope)) message = 'Checkout is unavailable. Try again in a moment.'
        } finally {
            busy = false
        }
    }

    function cancel() {
        if (!busy && subscription?.plan === 'plus' && !subscription.ending &&
            window.confirm('Cancel Weft+ at the end of the current billing period?')) void update(true)
    }
</script>

{#if subscription || message}
    <div class="mt-5 space-y-2 text-[14px]" data-testid="billing-preview">
        <h3 class="font-medium">Weft+ billing preview</h3>
        <p>Checkout uses Clerk’s test payment gateway.</p>
        {#if subscription?.plan === 'free'}
            <p>You’re on Free. No payment card is required.</p>
            {#if subscription.checkout}
                <p>Weft+ is $3.99 monthly or $39.99 annually in USD. Annual billing is paid upfront.</p>
                <button class="wf-link" onclick={() => void checkout()} disabled={busy}>Show checkout options</button>
                <div bind:this={node}></div>
            {/if}
        {:else if subscription?.plan === 'plus'}
            <p>Weft+ · {subscription.period === 'month' ? 'Monthly' : 'Annual'}</p>
            <p>
                {subscription.ending ? 'Your Plus access ends' : 'Your current billing period ends'}
                {new Date(subscription.paidThrough).toLocaleDateString(undefined, { dateStyle: 'medium' })}.
            </p>
            {#if !subscription.ending}
                <button class="wf-link" onclick={cancel} disabled={busy || !!message}>Cancel renewal</button>
            {/if}
        {/if}
        {#if message}<p role="alert">{message}</p>{/if}
        <button class="wf-link block" onclick={() => void update()} disabled={busy}>Refresh billing status</button>
    </div>
{/if}
