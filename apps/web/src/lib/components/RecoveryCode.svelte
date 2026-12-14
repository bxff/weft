<script lang="ts">
    let { code }: { code: string } = $props()
    let label = $state('Copy')
    async function copy() {
        try {
            await navigator.clipboard.writeText(code)
            label = 'Copied'
        } catch { label = 'Select the code to copy it' }
    }
</script>

<div class="my-4 flex flex-wrap items-center gap-3">
    <code class="wf-icode select-all break-all" data-testid="recovery-code">{code}</code>
    <button type="button" class="wf-link" onclick={copy}>{label}</button>
</div>
