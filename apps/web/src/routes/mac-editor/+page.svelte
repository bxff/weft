<script lang="ts">
    import { onMount } from 'svelte'
    import { registerNotebookWorker } from '$lib/notebook-offline'
    import { receivePage } from '../../../mac/frame-guest'

    let host: HTMLDivElement
    let menu: HTMLDivElement

    onMount(() => {
        if (parent === window) return
        const cancel = registerNotebookWorker()
        const disconnect = receivePage(host, menu)
        return () => {
            disconnect()
            cancel()
        }
    })
</script>

<div class="wf-notebook">
    <div class="canvas" bind:this={host}></div>
    <div class="menu" bind:this={menu}></div>
</div>

<style>
    .canvas { position: fixed; inset: 0; }
    .menu { position: fixed; top: 8px; right: 8px; z-index: 201; display: flex; }
</style>
