<script lang="ts">
    import { onMount, tick } from 'svelte'
    import { guardedAccountEmail } from '$lib/auth'
    import type { Access } from '$lib/keys'
    import type { StorageUsage } from '$lib/library-access'
    import { formatBytes } from '$lib/utils'

    let { access, onPlan }: {
        access: Access
        onPlan?: (free: boolean, usage: StorageUsage) => void
    } = $props()
    type Period = 'month' | 'annual'
    type Plan = { plusLimit: number; multipleSubscriptions?: boolean } & (
        { plan: 'free'; checkout: boolean; pendingPeriod?: Period; retryPeriod?: Period; bothPeriods?: boolean; pendingRef?: string; paymentDue?: boolean } |
        { plan: 'plus'; period: Period; paidThrough: number; ending: boolean; bothPaid?: boolean; otherCheckout?: boolean }
    )
    let plan = $state<Plan>()
    let message = $state('')
    let manage = $state(false)
    let busy = $state(false)
    let choosing = $state(false)
    const dismissalKey = 'weft.dismissed-checkout'
    let hiddenRef = $state<string>()
    let dismissed = $derived(plan?.plan === 'free' && !!hiddenRef && plan.pendingRef === hiddenRef)

    function dismiss(ref: string) {
        hiddenRef = ref
        try { sessionStorage.setItem(dismissalKey, ref) } catch {}
    }

    let period = $state<Period>('month')
    let section = $state<HTMLElement>()
    const lifetime = new AbortController()

    onMount(() => {
        const relay = (import.meta.env.PUBLIC_CLOUD_URL || location.origin).trim().replace(/\/$/, '')
        if (!access.scope.clerkAccount || access.scope.relay !== relay) return
        try { hiddenRef = sessionStorage.getItem(dismissalKey) ?? undefined } catch {}
        const direct = location.hash === '#weft-plus'
        void request('status').then(async () => {
            if (!direct) return
            await tick()
            section?.scrollIntoView({ block: 'center' })
        })
        return () => lifetime.abort()
    })

    async function request(action: 'status' | 'checkout' | 'portal', choice?: Period) {
        if (busy || !access.signedIn()) return
        busy = true
        message = ''
        const signal = AbortSignal.any([lifetime.signal, access.signal, AbortSignal.timeout(15_000)])
        try {
            const response = await fetch(access.scope.relay + '/api/account/creem/' + action, {
                method: 'POST', signal, redirect: 'error', credentials: 'omit',
                headers: { authorization: 'Bearer ' + await access.token(), 'content-type': 'application/json' },
                body: choice && JSON.stringify({ period: choice, email: guardedAccountEmail(access.scope) ?? undefined }),
            })
            if (!access.signedIn() || signal.aborted) return
            if (response.status === 404 && action === 'status') { plan = undefined; return }
            if (response.status === 409) {
                message = 'Your subscription is updating. Refresh your plan before trying again.'
                return
            }
            if (!response.ok && !(action === 'status' && response.status === 503)) throw Error()
            const result = await response.json()
            if (!access.signedIn() || signal.aborted) return
            if (action === 'status') {
                // The portal can still work while Creem is confirming a payment.
                manage = result.manage === true
                if (!response.ok || (result.plan !== 'free' && result.plan !== 'plus')) throw Error()
                plan = result
                if (result.usage) onPlan?.(result.plan === 'free', result.usage)
                if (result.plan !== 'free' || !result.checkout || result.paymentDue || result.retryPeriod) choosing = false
            } else {
                if (choice && choice !== result.period) throw Error()
                const url = new URL(result.url)
                if (!['https://creem.io', 'https://www.creem.io', 'https://checkout.creem.io',
                    'https://test-checkout.creem.io', 'https://portal.creem.io'].includes(url.origin) ||
                    url.username || url.password) throw Error()
                location.assign(url.href)
            }
        } catch {
            if (access.signedIn()) message = action === 'status' ? 'Couldn’t check your plan.' : action === 'checkout' ? 'Couldn’t open checkout. Refresh your plan and try again.' : 'Couldn’t open billing. Try again.'
        } finally { busy = false }
    }
</script>

{#if plan || message}
    <section bind:this={section} id="weft-plus" aria-label="Weft+ billing" aria-busy={busy}>
        <h2>Plan</h2>
        {#if !message && plan}
            {@const capacity = plan.plusLimit ? formatBytes(plan.plusLimit) : 'No account limit'}
            {#if plan.multipleSubscriptions}
                <p role="alert">
                    {#if plan.plan === 'plus' && plan.bothPaid}
                        You paid for two Weft+ subscriptions. Check your receipts and <a class="wf-link" href="mailto:musaab.khan@protonmail.com">contact support</a> about the extra payment.
                    {:else}
                        {plan.plan === 'plus' ? 'Weft+' : 'Free'} · Another subscription may still renew.
                        <a class="wf-link" href="mailto:musaab.khan@protonmail.com">Contact support</a> before retrying payment.
                    {/if}
                </p>
            {:else if plan.plan === 'plus'}
                <p>Weft+ · {plan.period === 'month' ? 'Monthly' : 'Annual'} · {capacity}</p>
                {#if plan.otherCheckout}<p>Close any other checkout tabs to avoid paying twice.</p>{/if}
                <p>{plan.ending ? 'Your subscription ends' : 'Your next renewal is'} on {new Date(plan.paidThrough).toLocaleDateString(undefined, { dateStyle: 'long' })}.</p>
            {:else if plan.paymentDue}
                <p>Weft+ renewal payment is overdue. Free storage limits apply until payment succeeds. Choose Manage subscription to update your payment method.</p>
            {:else if plan.pendingPeriod && !plan.checkout}
                <p role="status">Free · Checkout is unavailable. Refresh your plan to check payment status.</p>
            {:else if plan.retryPeriod}
                {@const retry = plan.retryPeriod}
                <p>We couldn’t confirm your {retry === 'month' ? 'monthly' : 'annual'} checkout. Resume it before changing plans.</p>
                <button class="wf-link mr-4" disabled={busy} onclick={() => request('checkout', retry)}>Resume checkout</button>
            {:else if plan.pendingPeriod && !choosing && !dismissed}
                {@const pending = plan.pendingPeriod}
                {#if plan.bothPeriods}
                    <p>Free · Both checkout links are open. Pay for only one billing cycle.</p>
                {:else}
                    <p>Free · Your {pending === 'month' ? 'monthly' : 'annual'} Weft+ checkout is pending.</p>
                    <button class="wf-link mr-4" disabled={busy} onclick={() => request('checkout', pending)}>Resume checkout</button>
                {/if}
                <button class="wf-link mr-4" disabled={busy} onclick={() => {
                    period = pending === 'month' ? 'annual' : 'month'
                    choosing = true
                }}>{plan.bothPeriods ? 'Choose billing cycle' : 'Change billing cycle'}</button>
                {#if plan.pendingRef}
                    {@const ref = plan.pendingRef}
                    <button class="wf-link mr-4" disabled={busy} onclick={() => dismiss(ref)}>Dismiss checkout</button>
                {/if}
            {:else}
                <p>Free · Notebooks stay in sync for 50 days after you open them.</p>
                {#if plan.checkout}
                    {#if choosing}
                        <fieldset disabled={busy}>
                            <legend>Weft+ keeps your whole library in sync{plan.plusLimit ? ', up to ' + capacity : ''}.</legend>
                            <div class="my-3 flex flex-wrap gap-x-6 gap-y-3">
                                <label><input type="radio" bind:group={period} value="month" /> US$5.99 a month</label>
                                <label><input type="radio" bind:group={period} value="annual" /> US$59.99 a year</label>
                            </div>
                            {#if plan.pendingPeriod}
                                <p>Close any other checkout tabs before paying. Earlier links may still work.</p>
                            {/if}
                            <p>Renews {period === 'month' ? 'monthly' : 'annually'} until you cancel. Creem handles payment.</p>
                            <button class="wf-library-action wf-library-action--primary mr-4" onclick={() => request('checkout', period)}>
                                {plan.bothPeriods || plan.pendingPeriod === period ? 'Resume checkout' : 'Continue to checkout'}
                            </button>
                            <button class="wf-nav" onclick={() => choosing = false}>Cancel</button>
                            <div class="mt-4 flex flex-wrap gap-4 text-[13px]">
                                <a class="wf-link" href="/terms" target="_blank" rel="noreferrer">Hosted Terms</a>
                                <a class="wf-link" href="/privacy" target="_blank" rel="noreferrer">Privacy Notice</a>
                                <a class="wf-link" href="https://www.creem.io/buyer-terms" target="_blank" rel="noreferrer">Creem Buyer Terms</a>
                            </div>
                        </fieldset>
                    {:else}
                        {#if dismissed && plan.pendingPeriod}
                            <p role="status">Close the payment tab to stay on Free. The link still works until it expires.</p>
                        {/if}
                        <button class="wf-link mr-4" disabled={busy} onclick={() => { choosing = true }}>Upgrade to Weft+</button>
                    {/if}
                {/if}
            {/if}
        {:else if message}
            <p role="status">{message}</p>
        {/if}
        {#if manage && (!choosing || message)}
            <button class="wf-link mr-4" disabled={busy} onclick={() => request('portal')}>Manage subscription</button>
        {/if}
        {#if message || (!choosing && (plan?.plan === 'plus' || plan?.pendingPeriod || manage))}
            <button class="wf-link" disabled={busy} onclick={() => request('status')}>Refresh plan</button>
        {/if}
    </section>
{/if}
