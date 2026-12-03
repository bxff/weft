<script lang="ts">
    import { onMount, tick } from 'svelte'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'
    import TabletBackup from '$lib/components/TabletBackup.svelte'
    import { connection } from '$lib/settings'
    import { currentUserLabel, clerkEnabled, signIn } from '$lib/auth'
    import { authHeaders } from '$lib/authedAsset'

    // Browsers can't SSH. This page prepares one command that installs the daemon
    // and connects the tablet to the account (no separate pair step).
    let host = $state('10.11.99.1')
    let copied = $state<'backup' | 'install' | null>(null)
    let backupConfirmed = $state(false)
    let copySetupButton = $state<HTMLButtonElement>()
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
            await tick()
            copySetupButton?.focus()
        } catch (e) {
            mintError = String(e instanceof Error ? e.message : e)
        } finally {
            minting = false
        }
    }

    const command = $derived(
        `bunx --bun @bxff/weft setup --host root@${host} --cloud ${server || '<your-server>'}` +
            ` --token ${token ?? '<TOKEN>'} --store-timeout ${storeTimeout}` +
            (autoUpdate ? '' : ' --no-auto-reinstall'),
    )

    async function copy(kind: 'backup' | 'install', text: string) {
        try {
            await navigator.clipboard.writeText(text)
            copied = kind
            setTimeout(() => (copied = null), 1500)
        } catch {
            const range = document.createRange()
            const el = document.getElementById(`${kind}-command`)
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

    <main class="mt-4 setup-guide" aria-labelledby="setup-title">
        <header>
            <h1 id="setup-title" class="my-4">Set up your reMarkable</h1>
            <p class="my-4">
                This installs the Weft sync agent on your tablet so its notebooks sync to your
                Weft account. The editor runs in your browser. You’ll use Terminal on your computer
                to back up and install over USB. Weft replaces reMarkable Cloud sync while installed.
            </p>
            <p class="my-4">
                <span style="color: var(--gray-b)">Supported today: reMarkable Paper Pro.</span>
                Back up your files before enabling Developer Mode. reMarkable 1 and 2 are
                experimental and don’t require Developer Mode. Their installer requires
                <code class="wf-icode">--experimental-rm2</code>.
            </p>
        </header>

        <section class="setup-step" aria-labelledby="setup-connect">
            <h2 id="setup-connect">1. Connect your tablet over USB</h2>
            <p>Connect a USB data cable to your computer, then wake and unlock the tablet.</p>
            <p class="tablet-path">
                <span class="tablet-path-label">On your tablet</span>
                <strong>Settings › General settings › Storage › USB web interface</strong>
            </p>
            <p>Turn on the USB web interface if you’re backing up over USB.</p>
        </section>

        <div class="setup-step">
            <TabletBackup bind:acknowledged={backupConfirmed} {copy} copied={copied === 'backup'} />
            {#if !backupConfirmed}
                <p class="setup-hint">Confirm your backup to see the reset and restore steps.</p>
            {/if}
        </div>

        {#if backupConfirmed}
            <section class="setup-step" aria-labelledby="setup-dev-mode">
                <h2 id="setup-dev-mode">3. Enable Developer mode on Paper Pro</h2>
                <p class="tablet-path">
                    <span class="tablet-path-label">On your tablet</span>
                    <strong>Settings › General › Software</strong>
                </p>
                <p>
                    Tap the current software version, then <strong>Advanced › Developer mode</strong>.
                    Read the notice, tap <strong>Accept</strong>, and enter your tablet passcode.
                    Tap <strong>Continue</strong> to start the factory reset, then <strong>Next</strong>
                    when the tablet restarts.
                </p>
                <p>
                    <a href="https://support.remarkable.com/articles/Knowledge/Developer-mode"
                        class="wf-link" target="_blank" rel="noreferrer">See reMarkable’s reset screen and instructions</a>
                </p>
            </section>
            <section class="setup-step" aria-labelledby="setup-restore">
                <h2 id="setup-restore">4. Restore and check your notebooks</h2>
                <p>
                    If you use reMarkable Cloud, <a
                        href="https://support.remarkable.com/articles/Knowledge/Pair-your-reMarkable-with-the-cloud"
                        class="wf-link" target="_blank" rel="noreferrer">re-pair with the same reMarkable account</a>
                    and let your files download.
                </p>
                <p>
                    For files still missing, reconnect USB and turn on <strong>USB web interface</strong>.
                    Open <a href="http://10.11.99.1" class="wf-link" target="_blank" rel="noreferrer">the tablet’s USB page</a>
                    and import those <code class="wf-icode">.rmdoc</code> archives from the backup’s
                    <code class="wf-icode">library</code> folder.
                </p>
                <p>Open your restored files in <strong>My files</strong> and check their pages and editable notes before installing Weft.</p>
            </section>
        {/if}

        <section class="setup-step" aria-labelledby="setup-ssh">
            <h2 id="setup-ssh">5. Get the SSH password</h2>
            <p class="tablet-path">
                <span class="tablet-path-label">On your tablet</span>
                <strong>Settings › General › Help › About › Copyrights and licenses</strong>
            </p>
            <p>
                Find <strong>GPLv3 Compliance</strong>. Enter the password only in your
                computer’s terminal when the installer asks for it.
            </p>
            <p>
                <a href="https://developer.remarkable.com/documentation/developer-mode#using-developer-mode"
                    class="wf-link" target="_blank" rel="noreferrer">See reMarkable’s SSH instructions</a>
            </p>
        </section>

        <section class="setup-step" aria-labelledby="setup-install">
            <h2 id="setup-install">6. Run the installer</h2>
            <p>
                After checking your restored notebooks, keep your tablet awake and connected over USB.
                On your computer, open Terminal and make sure <code class="wf-icode">bunx --version</code>
                and <code class="wf-icode">ssh -V</code> work. You’ll need
                <a href="https://bun.sh/docs/installation" class="wf-link">Bun</a> and OpenSSH.
            </p>

            <p class="setup-hint">
                Syncing to <span style="color: var(--gray-b)">{server || 'no server set'}</span>.
                To use a different server, open <a href="/settings" class="wf-link">Settings → Server</a>.
                {#if !hostedPairing}
                    See the <a href="https://github.com/bxff/weft/blob/main/SELFHOST.md#install-the-tablet" class="wf-link">self-hosted tablet instructions</a>
                    if your relay does not serve a tablet binary.
                {/if}
            </p>

            {#if hostedPairing}
                <p>
                    Hosted Weft sends synced notebooks and related files to the weft.page relay.
                    Hosted sync is not end-to-end encrypted. Read the <a href="/privacy" class="wf-link">Privacy Notice</a>.
                </p>
            {/if}

            {#if !ready}
                <p class="setup-hint">Checking whether you’re signed in…</p>
            {:else if !token && !userLabel && clerkEnabled()}
                <button type="button" class="wf-cta" onclick={() => void signIn('/install')}>Sign in to get your setup command</button>
            {:else if !token && !userLabel}
                <a href="/login?next=/install" class="wf-cta">Log in to get your setup command</a>
            {:else if !token}
                {#if hostedPairing}
                    <div class="my-3">
                        <input id="accept-hosted-terms" type="checkbox" bind:checked={acceptTerms} />
                        <label for="accept-hosted-terms">I agree to the Hosted Terms.</label>
                        <a href="/terms" target="_blank" rel="noopener" class="wf-link">Read the Hosted Terms</a>
                    </div>
                {/if}
                <button
                    type="button"
                    class="wf-cta disabled:opacity-50"
                    onclick={generate}
                    disabled={minting || (hostedPairing && !acceptTerms)}
                    data-testid="generate-setup"
                >{minting ? 'Generating…' : 'Generate setup command'}</button>
                {#if mintError}<p role="alert" style="color: var(--red)">{mintError}</p>{/if}
            {:else}
                <p role="status">Copy this command into Terminal and press Enter.</p>
                <div class="setup-command">
                    <code id="install-command" class="installer-cmd wf-code"><span class="line">{command}</span></code>
                    <button type="button" class="wf-cta" bind:this={copySetupButton} onclick={() => copy('install', command)}>
                        {copied === 'install' ? 'Copied' : 'Copy setup command'}
                    </button>
                </div>
            {/if}

            <p>
                When SSH prompts you, enter the tablet password from step 5. Terminal hides your typing.
                Keep the setup command private.
            </p>
            <details class="my-3">
                <summary>Advanced options and SSH help</summary>
                <div class="my-4 flex flex-col gap-4">
                    <label class="block">
                        <span>Tablet address</span>
                        <input
                            class="mt-1 block w-56 border px-3 py-1.5 text-sm"
                            style="border-color: var(--gray-3); border-radius: var(--radius); background: var(--gray-1); color: var(--gray-b)"
                            bind:value={host}
                        />
                        <span class="mt-1 block setup-hint">Keep 10.11.99.1 for USB. Use a Wi-Fi IP only if you’ve enabled SSH over Wi-Fi.</span>
                    </label>
                    <label class="block">
                        <span class="flex items-center gap-2.5">
                            <input type="checkbox" bind:checked={autoUpdate} class="accent-[var(--blue)]" />
                            Reinstall after firmware updates
                        </span>
                    </label>
                    <label class="block">
                        <span class="flex flex-wrap items-center gap-2.5">
                            Tablet → web delay
                            <input
                                type="number"
                                bind:value={storeTimeout}
                                min="500"
                                step="100"
                                class="w-20 border px-2 py-1 text-sm"
                                style="border-color: var(--gray-3); border-radius: var(--radius); background: var(--gray-1); color: var(--gray-b)"
                            />
                            ms
                        </span>
                        <span class="mt-1 block setup-hint">Lower values write to the tablet more often.</span>
                    </label>
                </div>
                <p class="my-3">
                    If SSH reports a changed host key after a reset, confirm you’re connected directly
                    to the intended tablet over USB. Then run <code class="wf-icode">ssh-keygen -R 10.11.99.1</code>
                    in your computer’s terminal and retry setup.
                </p>
            </details>
        </section>

        <section class="setup-step" aria-labelledby="setup-first-sync">
            <h2 id="setup-first-sync">7. Check your first sync</h2>
            <p class="my-4">
                When the installer finishes, keep the tablet awake and connected to Wi-Fi.
                <a href="/library?setup=1" class="wf-link">Check your library</a> for notebooks.
                It shows when a tablet reaches Weft. Names can appear before their pages and files finish uploading.
            </p>

            <p class="my-4 text-gray-7">
                If you kept the firmware update option on, Weft tries to reinstall after a
                reMarkable software update. If the app shows "tablet unreachable", run
                <code class="wf-icode">bunx --bun @bxff/weft doctor</code>.
            </p>
        </section>
    </main>

    <SiteFooter />
</div>

<style>
    h1 {
        color: var(--gray-f);
        font-size: 2rem;
        line-height: 1.2;
    }

    .setup-step :global(p) {
        margin-block: .75rem;
    }

    .setup-step :global(h2) {
        color: var(--gray-f);
        font-size: 1.125rem;
        font-weight: 500;
        margin-block: 1rem .5rem;
    }

    .setup-guide :global(.setup-hint),
    .tablet-path-label {
        color: var(--gray-9);
        font-size: .875rem;
    }

    .setup-step {
        min-width: 0;
        margin-block: 1.75rem;
    }

    .tablet-path {
        color: var(--gray-e);
        overflow-wrap: anywhere;
    }

    .tablet-path-label {
        display: block;
    }

    summary {
        cursor: pointer;
    }

    .setup-guide :global(:focus-visible) {
        outline: 2px solid var(--blue);
        outline-offset: 3px;
    }

    .setup-command {
        display: grid;
        grid-template-columns: minmax(0, 1fr) auto;
        align-items: start;
        gap: 0.75rem;
        margin-block: 1rem;
    }

    .installer-cmd {
        min-width: 0;
    }

    .installer-cmd .line {
        white-space: pre-wrap;
        overflow-wrap: anywhere;
    }

    @media (max-width: 480px) {
        .setup-command {
            grid-template-columns: minmax(0, 1fr);
            justify-items: start;
        }

        .installer-cmd {
            width: 100%;
        }
    }
</style>
