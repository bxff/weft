<script lang="ts">
    import { onMount } from 'svelte'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'
    import TabletBackup from '$lib/components/TabletBackup.svelte'
    import PaperProSetupFigure from '$lib/components/PaperProSetupFigure.svelte'
    import PaperProSetupTour from '$lib/components/PaperProSetupTour.svelte'
    import { connection } from '$lib/settings'
    import { currentUserLabel, clerkEnabled, signIn } from '$lib/auth'
    import { authHeaders } from '$lib/authedAsset'

    // Browsers can't SSH: the wizard emits one command that installs the daemon
    // and connects the tablet to the account (no separate pair step).
    let host = $state('10.11.99.1')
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
        (legacyTablet ? 'bun apps/cli/src/cli.ts setup --experimental-rm2' : 'bunx @bxff/weft setup') +
            ` --host root@${host} --cloud ${server || '<your-server>'}` +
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
            <p class="setup-note"><strong>reMarkable 1 or 2.</strong> No reset or Developer Mode is needed. Weft support is experimental.
                <button type="button" class="wf-link cursor-pointer" onclick={() => (legacyTablet = false)}>Switch to Paper Pro instructions</button>
            </p>
        {:else}
            <p class="setup-note"><strong>Paper Pro:</strong> Back up before enabling Developer Mode. Enabling it resets the tablet.</p>
            <p class="setup-note">Using a reMarkable 1 or 2?
                <a href="#connect" class="wf-link" onclick={() => { legacyTablet = true; backupConfirmed = false }}>Skip backup and reset; go to SSH</a>.
            </p>
        {/if}
        <details class="setup-options setup-models">
            <summary>Which tablets are supported?</summary>
            <p class="mt-2">
                Weft supports Paper Pro; reMarkable 1 and 2 builds are experimental and have not been verified on real hardware.
                Paper Pro, Paper Pro Move, and Paper Pure require a factory reset to enable Developer Mode.
                This walkthrough shows Paper Pro; the other newer models are not verified for Weft.
            </p>
        </details>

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

        <p class="my-4">
            Hosted Weft stores your synced files on its relay. Sync is not end-to-end encrypted.
            See the <a href="/privacy" class="wf-link">Privacy Notice</a>.
        </p>

        {#if !ready}
            <p class="my-2 text-[13px] text-gray-7">Checking whether you're signed in…</p>
        {:else if !token && !userLabel && clerkEnabled()}
            <div class="my-3 flex flex-wrap items-center gap-3">
                <button type="button" class="wf-cta" onclick={() => void signIn('/install')}>Sign in or sign up</button>
                <span class="text-[13px]" style="color: var(--gray-7)">
                    to prepare your setup command.
                </span>
            </div>
        {:else if !token && !userLabel}
            <div class="my-3 flex flex-wrap items-center gap-3">
                <a href="/login?next=/install" class="wf-cta">Log in</a>
                <span class="text-[13px]" style="color: var(--gray-7)">
                    to your self-hosted server to prepare your setup command.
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
            {#if token && backupConfirmed}
                <h2 class="setup-step">3. Enable Developer Mode on Paper Pro.</h2>
                <p class="mt-2 mb-3">
                    Skip if Developer Mode is already on. <strong class="setup-warning">Turning it on factory-resets the tablet.</strong>
                    Check your USB backup before continuing.
                </p>
                <PaperProSetupTour label="Developer Mode screens" slides={[
                    { screen: 'menu-button', caption: 'Open the menu in the upper-left corner.' },
                    { screen: 'settings-entry', caption: 'Tap Settings at the bottom of the menu.' },
                    { screen: 'general-software', caption: 'Open Software in General settings.' },
                    { screen: 'software-version', caption: 'Tap your current software version to show Advanced, if it isn’t visible.' },
                    { screen: 'software', caption: 'Select Advanced. Our test tablet already has Developer Mode on.' },
                    { caption: 'Select Developer Mode', instruction: 'Tap Developer Mode and read the information about the reset and reduced security.' },
                    { caption: 'Accept the warning', instruction: 'Tap Accept only after you’ve checked your backup.' },
                    { caption: 'Enter your passcode', instruction: 'Use your tablet’s unlock passcode if prompted.' },
                    { caption: 'Start the factory reset', instruction: 'Tap Continue to erase local files and restart.', warning: 'Stop here if any important files are missing from your backup.' },
                    { caption: 'Wait for the tablet to restart', instruction: 'The tablet restarts automatically. Wait for the setup screen.' },
                    { caption: 'Finish Developer Mode setup', instruction: 'Tap Next after restart. Then restore your notebooks and reconnect USB in step 4.' },
                ]} />
                <p>
                    See <a href="https://support.remarkable.com/s/article/Developer-mode" class="wf-link" target="_blank" rel="noreferrer">reMarkable’s instructions and reset screenshot</a>.
                </p>
            {:else}
                <p><strong>3. Developer Mode.</strong> Generate the setup command and confirm your backup first.</p>
            {/if}
        </section>

        <h2 id="restore" class="setup-step">4. Restore and check your notebooks.</h2>
        <p class="mt-2 mb-3">
            If you reset the tablet, follow the setup assistant until My files appears. To restore
            cloud-synced files, re-pair with the same <a href="https://support.remarkable.com/articles/Knowledge/Pair-your-reMarkable-with-the-cloud" class="wf-link" target="_blank" rel="noreferrer">reMarkable account</a>.
            Reconnect USB and turn on the
            <a href="http://10.11.99.1" class="wf-link" target="_blank" rel="noreferrer">USB web interface</a>,
            and import your <code class="wf-icode">.rmdoc</code> files.
        </p>
        <p class="my-2">
            Open the restored notebooks on the tablet. Check their pages and ink before continuing.
            Keep the backup on your computer.
        </p>

        {/if}

        <h2 id="connect" class="setup-step">{legacyTablet ? '2. Connect over SSH.' : '5. Connect the tablet.'}</h2>
        {#if legacyTablet}
            <p class="mt-2 mb-4">
                Connect the tablet with a USB data cable. On the tablet, open
                <strong>Settings › Help › Copyrights and licenses</strong> and look under
                <strong>GPLv3 Compliance</strong> for the SSH password. Keep it private.
            </p>
        {:else}
        <h3 class="setup-substep">5.1. Connect to Wi-Fi.</h3>
        <p class="mt-2 mb-4">
            Open <strong>Settings › Wi-Fi</strong> and join your network. Look for it under Connected to.
        </p>
        <PaperProSetupFigure screen="wifi" caption="Wi-Fi settings. Network names are hidden." />

        <h3 class="setup-substep">5.2. Find the SSH password.</h3>
        <p class="mt-2 mb-4">
            Leave the USB cable connected. Only use the tablet's Wi-Fi IP if SSH over Wi-Fi is already enabled.
        </p>

        <p class="mt-2 mb-4">
            Open <strong>Settings › General › Help › About › Copyrights and licenses</strong>.
            Look for <strong>GPLv3 Compliance</strong> (General Information on some versions).
        </p>

        <PaperProSetupTour label="SSH password location" slides={[
            { screen: 'menu-button', caption: 'Open the menu in the upper-left corner.' },
            { screen: 'settings-entry', caption: 'Tap Settings at the bottom of the menu.' },
            { screen: 'general-help', caption: 'Open Help in the Settings sidebar.' },
            { screen: 'help', caption: 'Open About, then tap Copyrights and licenses.' },
            { caption: 'Find GPLv3 Compliance', instruction: 'Find the SSH username and password under GPLv3 Compliance. Enter the password in your own Terminal when the installer asks for it.' },
        ]} />
        <p class="my-2">
            <a href="https://support.remarkable.com/s/article/Developer-mode#how-to-find-your-ssh-username-and-password" class="wf-link" target="_blank" rel="noreferrer">reMarkable’s SSH credential instructions</a>
        </p>

        {/if}

        <label class="my-4 block">
            <span class="text-gray-7">Tablet address</span>
            <input
                class="mt-1 block w-56 border px-3 py-1.5 text-sm outline-none focus:border-[var(--blue)]"
                style="border-color: var(--gray-3); border-radius: var(--radius); background: var(--gray-1); color: var(--gray-b)"
                bind:value={host}
            />
            <span class="mt-1 block text-[12px]" style="color: var(--gray-6)">
                USB: 10.11.99.1
            </span>
        </label>

        <details class="setup-options setup-installer-options">
            <summary class="wf-link">Installer options</summary>
            <div class="mt-3 flex flex-col gap-3 text-[14px]">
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
        </details>

        <h2 id="install" class="setup-step">{legacyTablet ? '3. Run the installer.' : '6. Run the installer.'}</h2>
        {#if legacyTablet}
            <p class="mt-2 mb-4">
                Open a current <a href="https://github.com/bxff/weft" class="wf-link">Weft source checkout</a> and
                run <code class="wf-icode">bun install</code>. The command below opts into the experimental
                reMarkable 1/2 build.
            </p>
        {/if}
        <p class="mt-2 mb-4">
            Run this command in Terminal. Enter the tablet’s SSH password when asked.
            Don’t share the command: it contains your tablet’s sync token.
        </p>

        <!-- The command is always visible; signing in just fills the <TOKEN>. -->
        <div class="my-4 flex min-w-0 items-start gap-3">
            <code class="installer-cmd wf-code min-w-0 flex-1"><span class="line">{command}</span></code>
            <button class="wf-link cursor-pointer disabled:opacity-40" onclick={copy} disabled={!token}>
                {copied ? 'Copied!' : 'Copy'}
            </button>
        </div>

        <h2 id="first-sync" class="setup-step">{legacyTablet ? '4. Check your first sync.' : '7. Check your first sync.'}</h2>
        <p class="mt-2 mb-4">
            Keep the tablet awake and on Wi-Fi. <a href="/library?setup=1" class="wf-link">Check your library</a>.
            Notebook names may appear first. Open a notebook and check that its pages and ink load.
        </p>

        <h2 id="firmware-updates" class="setup-step">After a firmware update</h2>
        <p class="my-4">
            Weft checks the tablet’s sync interface after an update. If the check fails, Weft stops and
            tries to restart reMarkable sync. Leave automatic repair on to let Weft try to restore its service files.
        </p>
        <p class="my-4">
            Verify that a notebook syncs after the tablet restarts. If it doesn’t, connect the tablet by USB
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
    .setup-models { font-size: 0.88rem; }

    .setup-step {
        margin-top: 2.5rem;
        scroll-margin-top: 1rem;
        color: var(--gray-f);
        font-weight: 600;
    }

    .setup-substep {
        margin-top: 1.2rem;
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

    .setup-options {
        margin-block: 1rem;
    }

    .setup-options summary {
        color: var(--gray-f);
        cursor: pointer;
    }

    .setup-installer-options summary {
        list-style: none;
        width: fit-content;
        color: var(--blue);
        font-size: 0.875rem;
    }

    .setup-installer-options summary::-webkit-details-marker { display: none; }
</style>
