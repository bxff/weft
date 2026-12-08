<script lang="ts">
    import PaperProSetupFigure from './PaperProSetupFigure.svelte'

    let { acknowledged = $bindable(false) }: { acknowledged: boolean } = $props()
    let makeBackup = $state(true)
</script>

<section id="backup" class="mt-8 mb-4 scroll-mt-4" aria-labelledby="backup-heading">
    <h2 id="backup-heading" class="font-semibold" style="color: var(--gray-f)">2. Back up your notebooks over USB.</h2>
    <p class="my-2">
        Turning on Developer Mode <strong>factory-resets the tablet</strong>. Save an editable copy of any notebook you need.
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
        <h3 class="backup-subhead">2.1. Open Storage on the tablet.</h3>
        <p class="my-2">
            Connect a USB data cable, unlock the tablet, and open <strong>Settings › General › Storage</strong>.
        </p>
        <PaperProSetupFigure screen="general" caption="General settings › Storage." />

        <h3 class="backup-subhead">2.2. Turn on the USB web interface.</h3>
        <p class="my-2">
            In Storage, <a href="https://support.remarkable.com/articles/Knowledge/Importing-and-exporting-files" class="wf-link" target="_blank" rel="noreferrer">turn on the stock USB web interface</a>.
            Open <a href="http://10.11.99.1" class="wf-link" target="_blank" rel="noreferrer">http://10.11.99.1</a> on your computer.
            The tablet’s files should appear.
        </p>
        <PaperProSetupFigure screen="storage" caption="The switch appears when USB is connected." />

        <h3 class="backup-subhead">2.3. Save your notebooks.</h3>
        <p class="my-2">
            Download cloud-only notebooks to the tablet first. Export <code class="wf-icode">.rmdoc</code>
            files from the USB web interface. PDFs don’t preserve editable ink.
            Without Connect, some notebooks outside the
            <a href="https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription"
                class="wf-link" target="_blank" rel="noreferrer">50-day sync window</a>
            may exist only on the tablet.
        </p>
        <p class="my-2">
            To back up in bulk, open a current <a href="https://github.com/bxff/weft" class="wf-link">Weft source checkout</a>
            in Terminal and run:
        </p>
        <code class="wf-code"><span class="line">bun install</span><span class="line">bun apps/cli/src/desktop.ts</span></code>
        <p class="my-2">In the backup wizard, choose a new folder on your computer, then scan and save the archives.</p>
        <details class="backup-terminal">
            <summary>Back up from Terminal instead</summary>
            <code class="wf-code"><span class="line">bun apps/cli/src/cli.ts backup --dry-run --output "$HOME/reMarkable backup"</span><span class="line">bun apps/cli/src/cli.ts backup --output "$HOME/reMarkable backup"</span></code>
            <p class="my-2">Use a new folder outside the checkout. The dry run checks what can be backed up without saving files.</p>
        </details>
        <h3 class="backup-subhead">2.4. Check the backup before resetting.</h3>
        <p class="my-2">
            <strong>Weft wizard or Terminal backup:</strong> Open the wizard, enter the full path to
            the folder you saved, and choose <strong>Verify saved backup</strong>. This checks the saved
            files, not whether they can be restored to the tablet.
        </p>
        <p class="my-2">
            <strong>Manual USB export:</strong> Check that you have an editable
            <code class="wf-icode">.rmdoc</code> for every notebook you need. Manual exports don’t use
            the Weft verifier.
        </p>
        <p class="my-2">
            USB import accepts up to <strong>100 MB per file</strong>. Don’t reset if a file is missing or
            you haven’t verified a way to restore it. The checkbox below records your confirmation;
            it can’t check your files.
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

<style>
    .backup-subhead {
        margin-top: 1.2rem;
        color: var(--gray-f);
        font-weight: 600;
    }

    .backup-terminal { margin-block: 0.75rem; }
    .backup-terminal summary { cursor: pointer; color: var(--gray-b); }

</style>
