<script lang="ts">
    import { onMount } from 'svelte'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'
    import TabletBackup from '$lib/components/TabletBackup.svelte'
    import PaperProSetupTour from '$lib/components/PaperProSetupTour.svelte'
    import { connection } from '$lib/settings'
    import { currentUserLabel, clerkEnabled, signIn } from '$lib/auth'
    import { authHeaders } from '$lib/authedAsset'

    // Browsers can't SSH: the wizard emits one command that installs the daemon
    // and connects the tablet to the account (no separate pair step).
    const usbHost = '10.11.99.1'
    let copied = $state(false)
    let backupConfirmed = $state(false)
    let legacyTablet = $state(false)
    // Setup parameters (map 1:1 to weft CLI flags).
    let autoUpdate = $state(true) //   --no-auto-reinstall when off: boot-guard self-heal after OTA
    // --store-timeout -> XOCHITL_STORE_TIMEOUT (xochitl.service drop-in): how
    // long xochitl buffers strokes before writing the .rm to disk. Lower =
    // faster tablet->web sync (daemon sees the write sooner). Default 1000ms.
    let storeTimeout = $state(500)

    // The command needs a device token tied to the account and the server it
    // mirrors to.
    const server = connection().cloudUrl
    let userLabel = $state<string | null>(null)
    let ready = $state(false)
    let token = $state<string | null>(null)
    let minting = $state(false)
    let mintError = $state<string | null>(null)
    const hostedPairing = server === 'https://api.weft.page' || server === 'https://weft.page'
    let acceptTerms = $state(false)

    onMount(() => {
        // Don't auto-mint the token: it's a credential, so showing it on load
        // risks leaking it. Mint only on a deliberate click.
        void currentUserLabel()
            .then((label) => (userLabel = label), () => (userLabel = null))
            .finally(() => (ready = true))
    })

    async function generate() {
        if (hostedPairing && !acceptTerms) return
        minting = true
        mintError = null
        try {
            const headers = await authHeaders(server)
            if (!headers.authorization) throw new Error('Sign in first.')
            let r: Response
            try {
                r = await fetch(`${server}/api/pair`, {
                    method: 'POST',
                    headers: { ...headers, 'content-type': 'application/json' },
                    body: JSON.stringify({ label: 'tablet' }),
                })
            } catch {
                // fetch rejects (network error) when the server is unreachable
                throw new Error(`Couldn't reach your weft server at ${server}. Is it running?`)
            }
            if (r.status === 401) throw new Error('Your session expired. Sign in again.')
            if (r.status === 503 || r.status === 507) {
                const failure = (await r.json().catch(() => null)) as { reason?: string } | null
                if (failure?.reason === 'capacity') {
                    throw new Error('This Weft server is at capacity. Try again later; nothing has been installed.')
                }
            }
            if (!r.ok) throw new Error(`Server error minting token (${r.status}).`)
            const reply = (await r.json().catch(() => null)) as { token?: unknown } | null
            const received = reply?.token
            if (typeof received !== 'string' || !/^chd_[0-9a-f]{32}$/.test(received)) {
                throw new Error('Weft did not return a valid tablet token. Try again.')
            }
            token = received
        } catch (e) {
            mintError = String(e instanceof Error ? e.message : e)
        } finally {
            minting = false
        }
    }

    const command = $derived(
        ('bunx @bxff/weft setup' + (legacyTablet ? ' --experimental-rm2' : '')) +
            ` --host root@${usbHost} --cloud ${server || '<your-server>'}` +
            ` --token ${token ?? '<TOKEN>'} --store-timeout ${storeTimeout}` +
            (autoUpdate ? '' : ' --no-auto-reinstall'),
    )

    async function copy() {
        try {
            await navigator.clipboard.writeText(command)
            copied = true
            setTimeout(() => (copied = false), 1500)
        } catch {
            const range = document.createRange()
            const el = document.querySelector('code.installer-cmd')
            if (el) {
                range.selectNodeContents(el)
                getSelection()?.removeAllRanges()
                getSelection()?.addRange(range)
            }
        }
    }
</script>

<div class="mx-auto max-w-[1280px] p-4">
    <SiteHeader />

    <main class="setup-shell">
        <header class="setup-header">
            <h1 class="setup-title">Set up your reMarkable</h1>
            <p>You’ll need a computer and a USB data cable.</p>
        </header>

        <nav class="setup-nav" aria-label="Setup steps">
            <a href="#prepare">1. Prepare</a>
            {#if !legacyTablet}
                <a href="#backup">2. Back up</a>
                <a href="#developer-mode">3. Developer Mode</a>
                <a href="#restore">4. Restore</a>
            {/if}
            <a href="#connect">{legacyTablet ? '2. SSH' : '5. Connect'}</a>
            <a href="#install">{legacyTablet ? '3. Install' : '6. Install'}</a>
            <a href="#first-sync">{legacyTablet ? '4. First sync' : '7. First sync'}</a>
        </nav>

        {#if legacyTablet}
            <p class="setup-note"><strong>reMarkable 1 or 2:</strong> Connect directly over USB and SSH. No Developer Mode or factory reset is required. We recommend backing up your notebooks before installing Weft. Support is experimental and hasn’t been tested on these models (yet).
                <button type="button" class="wf-link cursor-pointer" onclick={() => (legacyTablet = false)}>Switch to Paper Pro instructions</button>
            </p>
        {:else}
            <p class="setup-note"><strong>Paper Pro</strong> is the tablet tested for this guide. Back up first: enabling Developer Mode erases the tablet.</p>
            <p class="setup-note"><strong>reMarkable 1 or 2:</strong> No Developer Mode or factory reset is required. A backup is recommended, not required. Weft support is experimental and hasn’t been tested on these models (yet).
                <a href="#connect" class="wf-link" onclick={() => { legacyTablet = true; backupConfirmed = false }}>Go to SSH setup</a>.
            </p>
        {/if}
        <p class="setup-note"><strong>Paper Pro Move and Paper Pure:</strong> Not yet tested with Weft. Enabling Developer Mode erases these tablets too.</p>

        <h2 id="prepare" class="setup-step">1. Get ready on your computer.</h2>
        <p class="mt-2 mb-4">
            Install <a href="https://bun.sh/docs/installation" class="wf-link">Bun</a>
            and make sure OpenSSH is available. Sign in and generate your setup command.
        </p>

        <p class="my-2 text-[13px]" style="color: var(--gray-7)">
            Syncing to <span style="color: var(--gray-b)">{server || 'no server set'}</span>.
            Self-hosting? Point at your own server in
            <a href="/settings" class="wf-link">Settings → Server</a>.
            {#if !hostedPairing}
                See the <a href="/docs/self-hosting#pair-a-tablet" class="wf-link">self-hosted tablet instructions</a>
                if your relay does not serve a tablet binary.
            {/if}
        </p>

        {#if hostedPairing}
            <p class="my-4">
                Hosted Weft stores your synced files on its relay. Sync is not end-to-end encrypted.
                See the <a href="/privacy" class="wf-link">Privacy Notice</a>.
            </p>
        {:else if window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1'}
            <p class="my-4">Using hosted Weft? <a href="https://weft.page/install" class="wf-link">Open the hosted setup guide</a> to sign in with your Weft account.</p>
        {/if}

        {#if !ready}
            <p class="my-2 text-[13px] text-gray-7">Checking whether you're signed in…</p>
        {:else if !token && !userLabel && clerkEnabled()}
            <div class="my-3 flex flex-wrap items-center gap-3">
                <button type="button" class="wf-cta" onclick={() => void signIn('/install')}>Sign in or sign up</button>
                <span class="text-[13px]" style="color: var(--gray-7)">
                    {hostedPairing ? 'with your Weft account to prepare your setup command.' : 'to prepare your setup command.'}
                </span>
            </div>
        {:else if !token && !userLabel && hostedPairing}
            <div class="my-3 flex flex-wrap items-center gap-3">
                <a href="https://weft.page/install" class="wf-cta">Open hosted setup</a>
                <span class="text-[13px]" style="color: var(--gray-7)">to sign in with your Weft account.</span>
            </div>
        {:else if !token && !userLabel}
            <div class="my-3 flex flex-wrap items-center gap-3">
                <a href="/login?next=/install" class="wf-cta">Log in</a>
                <span class="text-[13px]" style="color: var(--gray-7)">
                    to prepare your setup command for the server shown above.
                </span>
            </div>
        {:else if !token}
            {#if hostedPairing}
                <div class="my-3">
                    <input id="accept-hosted-terms" type="checkbox" bind:checked={acceptTerms} />
                    <label for="accept-hosted-terms">I agree to the Hosted Terms.</label>
                    <a href="/terms" target="_blank" rel="noopener" class="wf-link">Read the Hosted Terms</a>
                    ·
                    <a href="/privacy" class="wf-link">Privacy Notice</a>
                </div>
            {/if}
            <div class="my-3 flex flex-wrap items-center gap-3">
                <button type="button" class="wf-cta disabled:opacity-50" onclick={generate} disabled={minting || (hostedPairing && !acceptTerms)} data-testid="generate-setup">
                    {minting ? 'Generating…' : 'Generate my token'}
                </button>
                <span class="text-[13px]" style="color: var(--gray-7)">
                    prepares the command for your account.
                </span>
            </div>
            {#if mintError}<p role="alert" class="my-2 text-[13px]" style="color: var(--red)">{mintError}</p>{/if}
        {:else}
            <p class="my-2 text-[12px]" style="color: var(--gray-6)">
                Command ready.
            </p>
        {/if}

        {#if !legacyTablet}
        <TabletBackup bind:acknowledged={backupConfirmed} />

        <section id="developer-mode" class="setup-reset" aria-label="Developer Mode">
            <h2 class="setup-step">3. Enable Developer Mode on Paper Pro.</h2>
            <p class="mt-2 mb-3">
                Already in Developer Mode? <a href="#connect" class="wf-link">Go to step 5</a>. <strong class="setup-warning">Turning it on factory-resets the tablet.</strong>
                Verify your USB backup first. After the reset, <a href="#restore" class="wf-link">restore it in step 4</a>.
            </p>
            {#if !token || !backupConfirmed}
                <p id="reset-preflight" class="my-2">Generate your setup command and complete the backup checklist before resetting.</p>
            {/if}
            <PaperProSetupTour label="Developer Mode screens" slides={[
                { screen: 'menu-button', caption: 'Open the menu in the upper-left corner.' },
                { screen: 'settings-entry', caption: 'Tap Settings at the bottom of the menu.' },
                { screen: 'general-software', caption: 'Open Software in General settings.' },
                { screen: 'software-version', caption: 'Tap your current software version to show Advanced, if it isn’t visible.' },
                { screen: 'software', caption: 'Turn on Advanced to reveal Developer mode.' },
                { screen: 'software-advanced', caption: 'Tap Developer mode.' },
            ]} />
            <ol class="my-3 list-decimal space-y-1 pl-[3ch]" aria-label="Developer Mode reset instructions">
                <li>Read the warning, then tap <strong>Accept</strong>.</li>
                <li>Enter your tablet’s unlock passcode if asked.</li>
                <li>If you can restore every notebook you need, tap <strong>Continue</strong> to reset and restart.</li>
                <li>On the setup screen, tap <strong>Next</strong> and follow the setup assistant.</li>
            </ol>
            <p>
                See <a href="https://support.remarkable.com/s/article/Developer-mode" class="wf-link" target="_blank" rel="noreferrer">reMarkable’s instructions and reset screenshot</a>.
            </p>
        </section>

        <h2 id="restore" class="setup-step">4. Restore and check your notebooks.</h2>
        <p class="mt-2 mb-3">
            If you reset the tablet, follow the setup assistant until My files appears. To restore
            cloud-synced files, re-pair with the same <a href="https://support.remarkable.com/articles/Knowledge/Pair-your-reMarkable-with-the-cloud" class="wf-link" target="_blank" rel="noreferrer">reMarkable account</a>.
            Reconnect USB, unlock the tablet, and turn the USB web interface back on in
            <strong>Settings › General › Storage</strong>. Open <a href="http://10.11.99.1" class="wf-link" target="_blank" rel="noreferrer">the USB web interface</a>
            and import the <code class="wf-icode">.rmdoc</code> files for notebooks still missing after sync.
        </p>
        <p class="my-2">
            Open the restored notebooks on the tablet. Check their pages and ink before continuing.
            Keep the backup on your computer.
        </p>

        {/if}

        <h2 id="connect" class="setup-step">{legacyTablet ? '2. Connect over SSH.' : '5. Connect the tablet over USB.'}</h2>
        {#if legacyTablet}
            <p class="mt-2 mb-4">
                Connect the tablet with a USB data cable. On the tablet, open
                <strong>Settings › Help › Copyrights and licenses</strong> and look under
                <strong>GPLv3 Compliance</strong> for the SSH password. Keep it private.
            </p>
        {:else}
        <p class="mt-2 mb-4">
            Connect the tablet to your computer with a USB data cable and leave it connected.
        </p>

        <p class="mt-2 mb-4">
            Open <strong>Settings › Help › Copyrights and licenses</strong> (under About).
            Look for <strong>GPLv3 Compliance</strong> (General Information on some versions). Enter the password only when the installer asks for it.
        </p>

        <PaperProSetupTour label="SSH password location" slides={[
            { screen: 'menu-button', caption: 'Open the menu in the upper-left corner.' },
            { screen: 'settings-entry', caption: 'Tap Settings at the bottom of the menu.' },
            { screen: 'general-help', caption: 'Open Help in the Settings sidebar.' },
            { screen: 'help', caption: 'Under About, tap Copyrights and licenses.' },
            { screen: 'ssh-compliance', caption: 'Find the SSH username and password under GPLv3 Compliance.' },
        ]} />

        {/if}

        <h2 id="install" class="setup-step">{legacyTablet ? '3. Run the installer.' : '6. Run the installer.'}</h2>
        {#if legacyTablet}
            <p class="mt-2 mb-4">
                This command uses the published Weft CLI and opts in to the experimental reMarkable 1/2 build.
                If you self-host, your relay needs to serve the 32-bit ARM tablet binary.
            </p>
        {/if}
        <p class="mt-2 mb-4">
            Run this command in Terminal. Enter the tablet’s SSH password when asked.
            Don’t share the command: it contains your tablet’s sync token.
        </p>

        <div class="my-3 flex flex-col gap-2 text-[14px]">
            <label class="flex flex-wrap items-center gap-2.5">
                <input type="checkbox" bind:checked={autoUpdate} class="accent-[var(--blue)]" />
                <span style="color: var(--gray-b)">Try to keep Weft after firmware updates</span>
            </label>
            <label class="flex flex-wrap items-center gap-2.5">
                <span style="color: var(--gray-b)">Tablet → web delay</span>
                <input
                    type="number"
                    bind:value={storeTimeout}
                    min="500"
                    step="100"
                    class="w-20 border px-2 py-1 text-sm outline-none focus:border-[var(--blue)]"
                    style="border-color: var(--gray-3); border-radius: var(--radius); background: var(--gray-1); color: var(--gray-b)"
                />
                <span style="color: var(--gray-b)">ms</span>
                <span class="text-[12px]" style="color: var(--gray-6)">(lower is faster but writes to the tablet more often, stock is 10s)</span>
            </label>
        </div>

        <!-- The command is always visible; signing in just fills the <TOKEN>. -->
        <div class="my-4 flex min-w-0 items-start gap-3">
            <code class="installer-cmd wf-code min-w-0 flex-1"><span class="line">{command}</span></code>
            <button class="wf-link cursor-pointer disabled:opacity-40" onclick={copy} disabled={!token}>
                {copied ? 'Copied!' : 'Copy'}
            </button>
        </div>

        <h2 id="first-sync" class="setup-step">{legacyTablet ? '4. Check your first sync.' : '7. Check your first sync.'}</h2>
        <p class="mt-2 mb-4">
            Keep the tablet awake and able to reach your Weft server. <a href="/library?setup=1" class="wf-link">Check your library</a>.
            Notebook names may appear first. Open a notebook and check that its pages and ink load.
        </p>

        <h2 id="firmware-updates" class="setup-step">Automatic firmware updates</h2>
        <p class="my-4">
            Leave <strong>Try to keep Weft after firmware updates</strong> on (the default). Weft is designed to
            resume syncing on its own after a compatible reMarkable update if it was running when the update
            was prepared. You don’t normally need to reinstall it or reconnect USB. If the new firmware’s sync interface isn’t supported, Weft stays off and tries
            to start reMarkable sync instead.
        </p>
        <p class="my-4">
            After the tablet restarts, check that a notebook syncs. If Weft sync doesn’t resume, connect the tablet by USB
            and run <code class="wf-icode">bunx @bxff/weft doctor</code>.
        </p>
    </main>

    <SiteFooter />
</div>

<style>
    .setup-shell {
        width: min(100%, 760px);
        margin: 2.25rem auto 0;
    }

    .setup-header {
        margin-bottom: 1.5rem;
    }

    .setup-title {
        margin-block: 0.25rem 0.65rem;
        color: var(--gray-f);
        font-size: clamp(1.75rem, 4vw, 2.5rem);
        line-height: 1.25;
        font-weight: 500;
    }

    .setup-nav {
        display: flex;
        flex-wrap: wrap;
        gap: 0.3rem 0.65rem;
        padding-block: 0.3rem;
        font-size: 0.86rem;
    }

    .setup-nav a {
        color: var(--gray-b);
        padding-block: 0.3rem;
    }

    .setup-nav a:hover { color: var(--gray-f); }
    .setup-note { margin-block: 1.25rem; }
    .setup-reset { margin-block: 2.5rem 1.25rem; }
    .setup-reset .setup-step { margin-top: 0; }

    .setup-step {
        margin-top: 2.5rem;
        scroll-margin-top: 1rem;
        color: var(--gray-f);
        font-weight: 600;
    }


    .setup-warning { color: var(--red); }

    .installer-cmd {
        white-space: pre-wrap;
        overflow-wrap: anywhere;
    }

    :global(.setup-shell .wf-code) {
        padding: 0;
        background: transparent;
        border: 0;
    }



</style>
