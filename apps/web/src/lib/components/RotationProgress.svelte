<script lang="ts">
    import type { TransferProgress } from '../../../../../device/revisions/client'
    let { progress, verifying }: { progress: TransferProgress; verifying: boolean } = $props()
    const count = $derived(verifying ? progress.receipt?.verified ?? 0 : progress.checked)
</script>

<p role="status">{count} of {progress.total} {progress.total === 1 ? 'notebook' : 'notebooks'} {verifying ? 'verified' : 'checked'}</p>
<progress class="my-3 block h-1.5 w-full accent-[var(--blue)]"
    aria-label={verifying ? 'Notebooks verified' : 'Notebooks checked'} max={progress.total || 1} value={count}></progress>
