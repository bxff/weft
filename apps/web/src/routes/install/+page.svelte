<script lang="ts">
    import { onMount } from 'svelte'
    import { setupCommand, weftCli } from '$lib/installer'
    import SiteHeader from '$lib/components/SiteHeader.svelte'
    import SiteFooter from '$lib/components/SiteFooter.svelte'
    import ShellCommand from '$lib/components/ShellCommand.svelte'
    import TabletBackup from '$lib/components/TabletBackup.svelte'
    import PaperProSetupTour from '$lib/components/PaperProSetupTour.svelte'
    let copied = $state(false)
    let backupConfirmed = $state(false)
    let legacyTablet = $state(false)
    let autoUpdate = $state(false)
    let storeTimeout = $state(500)
    let origin = $state('https://weft.page')
    onMount(() => { origin = location.origin })
    const command = $derived(setupCommand(origin, { legacyTablet, autoUpdate, storeTimeout }))

    async function copy() {
        try {
            await navigator.clipboard.writeText(command)
            copied = true
            setTimeout(() => (copied = false), 1500)
        } catch {
            const range = document.createRange()
            const el = document.querySelector('.installer-cmd code')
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

    <main class="setup-shell wf-content-column">
        <header class="setup-header">
            <h1 class="wf-page-title">Set up your reMarkable</h1>
        </header>

        {#if legacyTablet}
            <p class="setup-note"><strong>reMarkable 1 or 2:</strong> Connect directly over USB and SSH. No Developer Mode or factory reset is required. We recommend backing up your notebooks before installing Weft. Support is experimental and hasn’t been tested on these models (yet).
                <button type="button" class="wf-link cursor-pointer" onclick={() => (legacyTablet = false)}>Switch to Paper Pro instructions</button>
            </p>
        {:else}
            <p class="setup-note"><strong>Paper Pro</strong> is the tablet tested for this guide. Back up first: enabling Developer Mode erases the tablet.</p>
            <p class="setup-note"><strong>reMarkable 1 or 2:</strong> No Developer Mode or factory reset is required. A backup is recommended, not required. Weft support is experimental and hasn’t been tested on these models (yet).
                <a href="#prepare" class="wf-link" onclick={() => { legacyTablet = true; backupConfirmed = false }}>Go to SSH setup</a>.
            </p>
        {/if}
        <p class="setup-note"><strong>Paper Pro Move and Paper Pure:</strong> Not yet tested with Weft. Enabling Developer Mode erases these tablets too.</p>

        <h2 id="prepare" class="setup-step">1. Get ready on your computer.</h2>
        <p class="mt-2 mb-4">
            Install <a href="https://bun.sh/docs/installation" class="wf-link">Bun</a>,
            <a href="https://nodejs.org/" class="wf-link">Node.js</a> 22.2 or later and OpenSSH.
            Install a recent <a href="https://cli.github.com/" class="wf-link">GitHub CLI</a> to verify the tablet release.
            You don’t need to sign in to GitHub.
            You can also <a class="wf-link" href="/docs/tools#build-from-source">build from source</a>.
        </p>
        <p class="my-4">
            Sign in to <a href="/library" class="wf-link" target="_blank" rel="noopener">Library</a>.
            The first time, choose a Weft password.
            <strong>Use the same installer for a new or reset tablet.</strong> You can sign in on this computer without your old tablet.
        </p>
        <p class="my-4">
            Already syncing with Weft? <a class="wf-link" href="/docs/tools#update-an-encrypted-tablet">Update your installation</a>
            to keep this tablet’s profile and offline edits. Skip the reset and the new connection below.
        </p>

        {#if !legacyTablet}
        <TabletBackup bind:acknowledged={backupConfirmed} />

        <section id="developer-mode" class="setup-reset" aria-label="Developer Mode">
            <h2 class="setup-step">3. Enable Developer Mode on Paper Pro.</h2>
            <p class="mt-2 mb-3">
                Already in Developer Mode? <a href="#connect" class="wf-link">Go to step 5</a>. <strong class="setup-warning">Turning it on factory-resets the tablet.</strong>
                Verify your USB backup first. After the reset, <a href="#restore" class="wf-link">restore it in step 4</a>.
            </p>
            {#if !backupConfirmed}
                <p id="reset-preflight" class="my-2">Complete the backup checklist in step 2 to see the reset instructions.</p>
            {:else}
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
            {/if}
        </section>

        <h2 id="restore" class="setup-step">4. Restore and check your notebooks.</h2>
        <p class="mt-2 mb-3">
            After the reset, finish setup until My files appears. If you use reMarkable Cloud, re-pair
            with the same <a href="https://support.remarkable.com/articles/Knowledge/Pair-your-reMarkable-with-the-cloud" class="wf-link" target="_blank" rel="noreferrer">reMarkable account</a>
            and let it sync before importing missing files.
        </p>
        <p class="my-2">
            Reconnect USB and turn on the USB web interface in <strong>Settings › General › Storage</strong>.
            Keep the tablet awake and close any browser tab showing the USB library before running the restore.
        </p>
        <p class="my-2">
            Recreate the folders on the tablet with the names they had before the reset.
            Use the backup folder on your computer as the input.
        </p>
        <ShellCommand command={weftCli + ' restore --input "$HOME/reMarkable backup"'} />
        <p class="my-2">
            Confirm when prompted. Weft checks the restored files and native ink.
            Adding <code class="wf-icode">--to-root</code> discards the folder layout and puts all documents in My files.
        </p>
        <p class="my-2">
            Open the restored notebooks on the tablet. Check their pages and ink before continuing.
            Keep the backup on your computer.
        </p>
        <p class="my-2">
            To import individual files within the USB limit, open their destination folder and drag the <code class="wf-icode">.rmdoc</code> archives onto
            <a href="http://10.11.99.1" class="wf-link" target="_blank" rel="noreferrer">the tablet’s USB library</a>.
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
        <p class="mt-2 mb-4">
            This pauses reMarkable Cloud sync. Run the command in Terminal.
            Enter the tablet’s SSH password when asked. Open the private link printed in your terminal
            on this computer. Sign in, unlock your library and choose <strong>Connect tablet</strong>.
            If your browser blocks the connection, save the profile it offers. You can also get a file from
            <a class="wf-link" href="/settings#tablet" target="_blank" rel="noopener">Settings → Add tablet → Save tablet profile</a>.
            Replace <code class="wf-icode">--connect {origin}</code> in the command with
            <code class="wf-icode">--profile ~/Downloads/tablet.json</code> to use the saved file.
        </p>

        <div class="my-3 flex flex-col gap-2 text-[14px]">
            <label class="flex flex-wrap items-center gap-2.5">
                <input type="checkbox" bind:checked={autoUpdate} class="accent-[var(--blue)]" />
                <span style="color: var(--gray-b)">Try to keep Weft after firmware updates</span>
            </label>
            {#if autoUpdate}
                <p>
                    Automatic reinstall requires a source build. Use Rust, Zig and <code>cargo-zigbuild</code> to
                    <a class="wf-link" href="/docs/self-hosting#build-the-tablet-companion">build the tablet companion</a>
                    for {legacyTablet ? 'reMarkable 1 or 2' : 'Paper Pro'}.
                    Run setup from the root of the same checkout.
                </p>
            {:else}
                <p>Setup verifies the tablet release with GitHub CLI. After a firmware update, you may need to run setup again.</p>
                <p>Prefer a local build? <a class="wf-link" href="/docs/self-hosting#build-the-tablet-companion">Build the tablet companion</a> from source.</p>
            {/if}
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

        <div class="my-4 flex min-w-0 items-start gap-3">
            <ShellCommand {command} class="installer-cmd flex-1" />
            <button class="wf-link cursor-pointer" onclick={copy}>
                {copied ? 'Copied!' : 'Copy'}
            </button>
        </div>

        <h2 id="first-sync" class="setup-step">{legacyTablet ? '4. Check your first sync.' : '7. Check your first sync.'}</h2>
        <p class="mt-2 mb-4">
            Open <a href="/library" class="wf-link">Library</a>
            to follow the file count. When the files show as <strong>synced with Weft</strong>, open a notebook and check
            your latest page. <a class="wf-link" href="/docs/library#free-sync">Why are some files marked Not syncing?</a>
        </p>

        <h2 id="firmware-updates" class="setup-step">Automatic firmware updates</h2>
        <p class="my-4">
            A firmware update can pause Weft or restart reMarkable Cloud sync. To avoid uploads to reMarkable Cloud,
            keep Wi-Fi off on the tablet while you check sync. Connect over USB and run <code class="wf-icode">{weftCli} doctor</code>
            to check the companion. <a class="wf-link" href="/docs/firmware-updates">Read the results and reconnect Weft</a>.
        </p>
    </main>

    <SiteFooter />
</div>

<style>
    .setup-shell {
        margin-block-start: 2.25rem;
    }

    .setup-header {
        margin-bottom: 1.5rem;
    }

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

</style>
