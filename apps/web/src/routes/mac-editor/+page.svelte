<script lang="ts">
    import { onMount } from 'svelte'
    import { registerNotebookWorker } from '$lib/notebook-offline'
    import { mountCanvas } from '../../../mac/editor'
    import { listen, protocol, request } from '../../../mac/frame-port'

    let host: HTMLDivElement
    let menu: HTMLDivElement

    onMount(() => {
        if (parent === window) return
        const stop = new AbortController()
        const { signal } = stop
        const cancel = registerNotebookWorker()
        let editor: Awaited<ReturnType<typeof mountCanvas>> | undefined
        let opened = false
        function connect(event: MessageEvent) {
            const port = event.ports[0]
            if (!port || event.data !== protocol || event.source !== parent ||
                !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(event.origin)) return
            window.removeEventListener('message', connect)
            window.addEventListener('pagehide', () => port.postMessage({ op: 'closed' }), { once: true, signal })
            listen(port, signal, async message => {
                if (message.op === 'flush' && editor) return editor.flush()
                if (message.op !== 'open' || opened) throw Error('Reopen this page on your Mac.')
                opened = true
                editor = await mountCanvas(host, {
                    ...message.sheet, signal, menuTarget: menu,
                    asset: (name, active) => request(port, { op: 'photo', name }, active ?? signal),
                    async save(ink, overlay) { await request(port, { op: 'save', ink, overlay }, signal) },
                    status(value) { port.postMessage({ op: 'status', value }) },
                })
            })
        }
        window.addEventListener('message', connect, { signal })
        parent.postMessage(protocol, '*')
        return () => {
            stop.abort()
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
