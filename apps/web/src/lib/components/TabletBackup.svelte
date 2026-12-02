<script lang="ts">
    let { acknowledged = $bindable(false) }: { acknowledged: boolean } = $props()
    let makeBackup = $state(true)
</script>

<section class="my-4" aria-labelledby="backup-heading">
    <h2 id="backup-heading" style="color: var(--gray-f)">2. Back up your notebooks over USB.</h2>
    <p class="my-2">
        Enabling Developer Mode on Paper Pro <strong>factory-resets the tablet</strong>.
        Anything you haven’t backed up can be lost.
    </p>

    <fieldset class="my-3">
        <legend style="color: var(--gray-b)">Make a USB backup first?</legend>
        <div class="mt-2 flex flex-wrap gap-x-5 gap-y-2 text-[14px]">
            <label class="flex items-center gap-2">
                <input type="radio" bind:group={makeBackup} value={true}
                    onchange={() => (acknowledged = false)} class="accent-[var(--blue)]" />
                Yes (recommended)
            </label>
            <label class="flex items-center gap-2">
                <input type="radio" bind:group={makeBackup} value={false}
                    onchange={() => (acknowledged = false)} class="accent-[var(--blue)]" />
                No
            </label>
        </div>
    </fieldset>

    {#if makeBackup}
        <p class="my-2">
            Connect a USB data cable, unlock the tablet, and
            <a href="https://support.remarkable.com/articles/Knowledge/Importing-and-exporting-files"
                class="wf-link" target="_blank" rel="noreferrer">turn on the stock USB web interface</a>.
            On the tablet, find it under <strong>Settings › General settings › Storage</strong>.
            Download any cloud-only files you want to keep onto the tablet first.
            USB backup does not need a Weft account or Connect.
        </p>
        <p class="my-2">
            In a current <a href="https://github.com/bxff/weft" class="wf-link">Weft source checkout</a>
            with Bun installed, run <code class="wf-icode">bun install</code>. To open the desktop
            backup wizard, run <code class="wf-icode">bun apps/cli/src/desktop.ts</code>. For the terminal workflow:
        </p>
        <div class="my-2">
            <code class="wf-code"><span class="line">bun apps/cli/src/cli.ts backup --dry-run --output "$HOME/reMarkable backup"</span><span class="line">bun apps/cli/src/cli.ts backup --output "$HOME/reMarkable backup"</span></code>
        </div>
        <p class="my-2">
            The scan shows tablet-reported sizes where available, not final archive sizes.
            Replace <code class="wf-icode">"$HOME/reMarkable backup"</code> with a new folder on your
            chosen drive, outside the source checkout. This website can’t see its free space, but the CLI can check it.
        </p>
        <p class="my-2">
            Without the CLI, open <a href="http://10.11.99.1" class="wf-link" target="_blank" rel="noreferrer">http://10.11.99.1</a>
            and export editable <code class="wf-icode">.rmdoc</code> files. PDFs alone aren’t
            editable backups of handwritten notes. Without Connect, notebooks outside the
            <a href="https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription"
                class="wf-link" target="_blank" rel="noreferrer">50-day sync window</a>
            may exist only on the tablet.
        </p>
        <p class="my-2">
            Check for missing files before changing the tablet. Stock USB import allows up to
            <strong>100 MB per file</strong>. Verify a separate restore path for larger or unsupported
            archives. If you have a separate disposable tablet, you can test an import there.
            After the reset, import and check your documents on the tablet before installing Weft.
        </p>
    {:else}
        <p class="my-2">
            Skip only if you already have a backup you’ve checked you can restore, or the
            tablet is empty. Resetting will erase its local files.
        </p>
    {/if}

    <label class="my-3 flex items-start gap-2 text-[14px]">
        <input type="checkbox" bind:checked={acknowledged} class="mt-1 accent-[var(--blue)]" />
        <span>{makeBackup ? 'I’ve reviewed the backup coverage and protected the files I need.' : 'I have a backup I can restore, or my tablet is empty.'}</span>
    </label>
</section>
