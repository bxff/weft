<script lang="ts">
    let { acknowledged = $bindable(false), copy, copied }: {
        acknowledged: boolean
        copy: (kind: 'backup', text: string) => Promise<void>
        copied: boolean
    } = $props()
    let method = $state<'usb' | 'cloud' | 'empty'>('usb')

    const backupCommand = [
        'git clone --depth 1 https://github.com/bxff/weft.git weft-backup &&',
        'cd weft-backup &&',
        'bun install --filter @bxff/weft --frozen-lockfile &&',
        'bun apps/cli/src/cli.ts backup --output "$HOME/reMarkable backup"',
    ]
</script>

<section aria-labelledby="backup-heading">
    <h2 id="backup-heading">2. Back up your notebooks</h2>
    <p>
        Enabling Developer Mode on Paper Pro <strong>factory-resets the tablet</strong>.
        Back up over USB before resetting if any files or recent edits exist only on your tablet.
    </p>

    <fieldset class="my-3">
        <legend style="color: var(--gray-b)">Where will you restore your notebooks from?</legend>
        <div class="mt-2 flex flex-wrap gap-x-5 gap-y-2">
            <label class="flex items-center gap-2">
                <input type="radio" bind:group={method} value="usb"
                    onchange={() => (acknowledged = false)} class="accent-[var(--blue)]" />
                USB backup (recommended)
            </label>
            <label class="flex items-center gap-2">
                <input type="radio" bind:group={method} value="cloud"
                    onchange={() => (acknowledged = false)} class="accent-[var(--blue)]" />
                Verified reMarkable Cloud copy
            </label>
            <label class="flex items-center gap-2">
                <input type="radio" bind:group={method} value="empty"
                    onchange={() => (acknowledged = false)} class="accent-[var(--blue)]" />
                Empty tablet
            </label>
        </div>
    </fieldset>

    {#if method === 'usb'}
        <p>
            The Terminal command scans My files and saves every document the tablet can export as editable
            <code class="wf-icode">.rmdoc</code> archives. Download any cloud-only files you need onto
            the tablet first. You can do this before creating a Weft account or enabling Developer Mode.
        </p>
        <p>
            With the USB web interface on, open Terminal on your computer. With Git and
            <a href="https://bun.sh/docs/installation" class="wf-link">Bun</a> installed, run these lines
            from a folder where you can create a new <code class="wf-icode">weft-backup</code> checkout. The archives go in a new folder in your home directory.
            Press Enter when the CLI asks whether to start the backup.
        </p>
        <div class="my-3">
            <code id="backup-command" class="wf-code">
                {#each backupCommand as line}<span class="line">{line}</span>{/each}
            </code>
            <button type="button" class="wf-cta mt-2" onclick={() => copy('backup', backupCommand.join('\n'))}>
                {copied ? 'Copied' : 'Copy backup command'}
            </button>
        </div>
        <p>
            Wait for the backup report. If files are missing, resolve the failure before you reset. To retry,
            run the last command again from the checkout with a new output folder.
            Stock USB import supports archives up to <strong>100 MB per file</strong>. Verify another restore path
            for anything larger. See the
            <a href="https://github.com/bxff/weft/blob/main/apps/cli/BACKUP.md" class="wf-link">Terminal backup guide</a>.
        </p>
    {:else if method === 'cloud'}
        <p>
            reMarkable Connect includes unlimited cloud sync. You can skip the USB backup once you’ve verified
            that all the files and latest edits you need are in the same reMarkable account.
        </p>
        <p>
            On your tablet, run <strong>Settings › Cloud › Check sync</strong>, then compare your library with
            <a href="https://my.remarkable.com/myfiles" class="wf-link" target="_blank" rel="noreferrer">reMarkable My files</a>.
            Make a USB backup if anything is missing or out of date. Without Connect, older documents may only
            be available on the tablet.
        </p>
    {:else}
        <p>Check My files before resetting. The reset erases any files stored on the tablet.</p>
    {/if}

    <label class="my-3 flex items-start gap-2">
        <input type="checkbox" bind:checked={acknowledged} class="mt-1 accent-[var(--blue)]" />
        <span>
            {#if method === 'usb'}I’ve confirmed that I can restore the files I need from my backup.
            {:else if method === 'cloud'}I’ve verified the files and latest edits I need in reMarkable Cloud.
            {:else}I’ve confirmed the tablet has no files I need to keep.
            {/if}
        </span>
    </label>
</section>

<style>
    .wf-code .line {
        white-space: pre-wrap;
        overflow-wrap: anywhere;
    }
</style>
