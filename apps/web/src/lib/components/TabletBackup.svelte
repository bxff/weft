<script lang="ts">
    let { acknowledged = $bindable(false) }: { acknowledged: boolean } = $props()
    let makeBackup = $state(true)
</script>

<section aria-labelledby="backup-heading">
    <h2 id="backup-heading" style="color: var(--gray-f)">2. Back up your notebooks over USB</h2>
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
            Connect a USB data cable and unlock the tablet. Download any cloud-only files you
            want to keep onto the tablet first. USB backup does not need a Weft account or Connect.
        </p>
        <p class="my-3 break-words">
            <span class="block text-[13px] text-[var(--gray-9)]">On your tablet</span>
            <strong>Settings › General settings › Storage › USB web interface</strong>
            <br />
            <a href="https://support.remarkable.com/articles/Knowledge/Importing-and-exporting-files"
                class="wf-link" target="_blank" rel="noreferrer">reMarkable’s USB export instructions</a>
        </p>
        <p class="my-2">
            On your computer, open <a href="http://10.11.99.1" class="wf-link" target="_blank" rel="noreferrer">http://10.11.99.1</a>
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
        <details class="my-3">
            <summary class="cursor-pointer">Back up multiple notebooks from Terminal</summary>
            <p class="my-2">
                On your computer, use a <a href="https://github.com/bxff/weft" class="wf-link">Weft source checkout</a>
                with Bun installed and run <code class="wf-icode">bun install</code>. Use the first command
                to check what the tablet can export, then run the second to save the archives.
            </p>
            <div class="my-2">
                <code class="wf-code"><span class="line">bun apps/cli/src/cli.ts backup --dry-run --output "$HOME/reMarkable backup"</span><span class="line">bun apps/cli/src/cli.ts backup --output "$HOME/reMarkable backup"</span></code>
            </div>
            <p class="my-2">
                The scan shows tablet-reported sizes where available. The CLI checks destination free space
                when possible. Choose a new folder on the drive where you want to keep your backup, outside
                the source checkout. See the <a href="https://github.com/bxff/weft/blob/main/apps/cli/BACKUP.md"
                    class="wf-link">terminal backup instructions</a> for how to check your archives.
            </p>
        </details>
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
