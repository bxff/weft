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
        USB saves the tablet’s native files. If you already use Weft, sync first and keep an
        <a href="/docs/editing#download-your-notes" class="wf-link">encrypted export</a>
        for browser shapes and history. Save your recovery key separately.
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
            reMarkable’s <a href="https://support.remarkable.com/s/article/Using-reMarkable-without-a-subscription"
                class="wf-link" target="_blank" rel="noreferrer">50-day sync window</a> may exist only on the tablet.
        </p>
        <p class="my-2">
            From the Weft folder you used in step 1, run this command in Terminal. Choose a new folder for the backup.
        </p>
        <ShellCommand command={'bun apps/cli/src/cli.ts backup --output "$HOME/reMarkable backup"'} />
        <h3 class="backup-subhead">2.3. Check the backup before resetting.</h3>
        <p class="my-2">
            Check the file list in Terminal. USB restore accepts up to <strong>100 MB per file</strong>.
            One larger <code class="wf-icode">.rmdoc</code> stops the entire restore, even if the backup saved every file.
        </p>
        <p class="my-2">
            If two folders under the same parent share a name, USB restore can’t tell them apart.
            Give each folder a unique name on the tablet and make a new backup.
        </p>
        <p class="my-2">
            Leave the tablet connected and close the USB library tab. This check reads the files again without uploading anything.
        </p>
        <ShellCommand command={'bun apps/cli/src/cli.ts restore --before-reset --input "$HOME/reMarkable backup"'} />
        <p class="my-2">
            <strong>Do not reset</strong> unless the check verifies every file and folder.
            If it fails, keep the originals on your tablet. If you edit a file after the check, back up again.
        </p>
    {:else}
        <p class="my-2">
            Skip only if you already have a backup you’ve checked you can restore, or the
            tablet is empty. Resetting will erase its local files.
        </p>
    {/if}

    <label class="my-3 flex items-start gap-2 text-[14px]">
        <input type="checkbox" bind:checked={acknowledged} class="mt-1 accent-[var(--blue)]" />
        <span>{makeBackup ? 'The pre-reset check verified every document and folder in My files.' : 'I have a backup I can restore, or my tablet is empty.'}</span>
    </label>
</section>

<style>
    .backup-subhead {
        margin-top: 1.2rem;
        color: var(--gray-f);
        font-weight: 600;
    }
</style>
