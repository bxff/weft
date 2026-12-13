import { onDestroy } from 'svelte'
import { SvelteSet } from 'svelte/reactivity'
import type { Library } from '../../../../device/revisions/client'

// One observer and a small queue for the grid. Leaving the viewport
// cancels pending reads and releases the browser's decoded image too.
export function previews(library: () => Library, online: () => boolean) {
    const visible = new SvelteSet<Element>()
    const observer = new IntersectionObserver(entries => {
        for (const e of entries) if (e.isIntersecting) visible.add(e.target)
        else visible.delete(e.target)
    })
    let running = 0
    const queue = new Set<() => Promise<void>>()
    function pump() {
        for (const load of queue) {
            if (running >= 3) break
            running++
            queue.delete(load)
            void load().finally(() => { running--; pump() })
        }
    }
    // A tablet can replace its cover without changing the directory.
    let refresh = $state(0)
    const timer = setInterval(() => { if (!document.hidden && online()) refresh++ }, 120_000)
    onDestroy(() => { clearInterval(timer); observer.disconnect() })

    return (node: HTMLImageElement) => {
        let id = '', owner = library()
        function release() {
            if (id) URL.revokeObjectURL(node.src)
            node.removeAttribute('src')
            node.hidden = true
            id = ''
        }
        node.onerror = release
        const card = node.parentElement!
        observer.observe(card)
        $effect(() => {
            if (!visible.has(card)) return release()
            const open = library(), mode = online() ? 'prefer-online' : 'local'
            if (open !== owner) { release(); owner = open }
            void refresh
            const stop = new AbortController()
            const load = async () => {
                try {
                    const cover = await open.cover(node.dataset.document!, mode,
                        AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)]))
                    if (stop.signal.aborted || cover?.id === id) return
                    release()
                    if (cover) {
                        node.src = URL.createObjectURL(new Blob([new Uint8Array(cover.image)], { type: 'image/png' }))
                        node.hidden = false
                        id = cover.id
                    }
                } catch {
                    if (!stop.signal.aborted) release()
                }
            }
            queue.add(load)
            pump()
            return () => { queue.delete(load); stop.abort() }
        })
        return { destroy() {
            observer.unobserve(card)
            visible.delete(card)
            release()
        } }
    }
}
