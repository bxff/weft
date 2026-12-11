<script lang="ts">
    import ShellCommand from "./ShellCommand.svelte"
    import PaperProSetupTour from './PaperProSetupTour.svelte'

    let { acknowledged = $bindable(false) }: { acknowledged: boolean } = $props()
    let makeBackup = $state(true)
</script>

<section id="backup" class="mt-8 mb-4 scroll-mt-4" aria-labelledby="backup-heading">
    <h2 id="backup-heading" class="font-semibold" style="color: var(--gray-f)">2. Back up your notebooks over USB.</h2>
    <p class="my-2">
        Turning on Developer Mode <strong>factory-resets the tablet</strong>. Save an editable copy of any notebook you need.
    </p>
    <p class="my-2">
        USB saves the tablet’s native files. To keep synced browser shapes editable, save a
        <a href="/docs/editing#download-your-notes" class="wf-link">synced-library export</a>
        from hosted Weft. If you enabled
        <a href="/docs/self-hosting-operations#optional-tablet-recovery-checkpoints" class="wf-link">tablet recovery checkpoints</a>,
        copy them off the tablet separately before a reset.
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
        <h3 class="backup-subhead">2.1. Turn on the USB web interface.</h3>
        <p class="my-2">
            Connect a USB data cable, unlock the tablet, and open <strong>Settings › General › Storage</strong>.
            In Storage, <a href="https://support.remarkable.com/articles/Knowledge/Importing-and-exporting-files" class="wf-link" target="_blank" rel="noreferrer">turn on the stock USB web interface</a>.
        </p>
        <PaperProSetupTour label="USB web interface screens" slides={[
            { screen: 'general', caption: 'Open Storage in General settings.' },
            { screen: 'storage', caption: 'Turn on the USB web interface. The switch appears when USB is connected.' },
        ]} />
        <p class="my-2">
            Open <a href="http://10.11.99.1" class="wf-link" target="_blank" rel="noreferrer">http://10.11.99.1</a> on your computer.
            The tablet’s files should appear.
        </p>

        <h3 class="backup-subhead">2.2. Back up from Terminal.</h3>
        <p class="my-2">
            On the tablet, download any cloud-only notebooks first. Without Connect, some notebooks outside
            the <a href="https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription"
                class="wf-link" target="_blank" rel="noreferrer">50-day sync window</a> may exist only on the tablet.
        </p>
        <p class="my-2">
            Run this command in Terminal. Choose a new folder for the backup.
        </p>
        <ShellCommand command={'bunx @bxff/weft backup --output "$HOME/reMarkable backup"'} />
        <h3 class="backup-subhead">2.3. Check the backup before resetting.</h3>
        <p class="my-2">
            The backup command checks each editable <code class="wf-icode">.rmdoc</code> archive as it saves
            it. Check the Terminal summary and the report in the backup folder. Make sure all the
            notebooks you need were saved. A successful backup is not a test restore.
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

</style>
