<script lang="ts">
    import type { GuestRecovery } from '../../../../../device/revisions/guest-recovery'
    import { downloadBytes } from '../download'

    let { recovery }: { recovery: GuestRecovery } = $props()
</script>

{#if recovery === 'unavailable'}
    <p class="mt-4">This browser couldn’t check for unsynced edits.</p>
{:else if recovery.length}
    <h2 class="mt-6 font-semibold">Unsynced edits</h2>
    <p class="mt-2">A new link can’t send edits saved under this link.</p>
    {#if recovery.some(copy => copy.file)}
        <p class="mt-2">Download a copy before leaving this screen. Each unencrypted .rm file contains everyone’s ink and text at your last local save. Photos and backgrounds are excluded.</p>
    {/if}
    <ul class="mt-4 space-y-2">
        {#each recovery as { number, file }}
            <li>
                {#if file}
                    <button class="wf-dialog-button" onclick={() => downloadBytes(file, `page-${number}.rm`)}>
                        Download page {number} (.rm)
                    </button>
                {:else}
                    Couldn’t make a local copy of page {number}.
                {/if}
            </li>
        {/each}
    </ul>
{/if}
