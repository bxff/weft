import { onDestroy } from 'svelte'
import { SvelteSet } from 'svelte/reactivity'
import type { Library } from '../../../../device/revisions/client'

// Cancel offscreen requests but keep a bounded set of recently seen
// thumbnails mounted. The encrypted disk cache survives grid navigation.
export function previews(library: () => Library, online: () => boolean) {
    const visible = new SvelteSet<Element>()
    const observer = new IntersectionObserver(entries => {
        for (const e of entries) if (e.isIntersecting) visible.add(e.target)
        else visible.delete(e.target)
    })
    const recent = new Map<() => void, number>()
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
        let id = '', owner = library(), size = 0, checked = -1
        function release() {
            recent.delete(release)
            if (id) URL.revokeObjectURL(node.src)
            node.removeAttribute('src')
            node.hidden = true
            id = ''
            size = 0
            checked = -1
        }
        function show(cover: Awaited<ReturnType<Library['cover']>>) {
            if (cover?.id === id) return
            release()
            if (!cover) return
            node.src = URL.createObjectURL(new Blob([new Uint8Array(cover.image)], { type: 'image/png' }))
            node.hidden = false
            id = cover.id
            size = cover.image.length
        }
        node.onerror = release
        const card = node.parentElement!
        observer.observe(card)
        $effect(() => {
            const open = library()
            if (open !== owner) { release(); owner = open }
            if (!visible.has(card)) {
                if (!id) return
                recent.set(release, size)
                let bytes = [...recent.values()].reduce((n, b) => n + b, 0)
                for (const [drop, n] of recent) {
                    if (recent.size <= 64 && bytes <= (16 << 20)) break
                    drop()
                    bytes -= n
                }
                return
            }
            recent.delete(release)
            const generation = refresh, offline = !online()
            if (id && (offline || checked === generation)) return
            const stop = new AbortController()
            const doc = node.dataset.document!
            const load = async () => {
                const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)])
                try {
                    const cover = await open.cover(doc, 'prefer-online', signal)
                    if (signal.aborted) return
                    show(cover)
                    checked = generation
                } catch {
                    // Keep the last verified image during a transient outage.
                }
            }
            // Only relay reads contend for the three transfer slots. Render
            // the encrypted local cache first, even if every slot is stalled.
            async function hydrate() {
                if (!id) {
                    const cached = await open.cover(doc, 'local', stop.signal).catch(() => undefined)
                    if (stop.signal.aborted) return
                    show(cached)
                }
                if (offline) return
                queue.add(load)
                pump()
            }
            void hydrate()
            return () => { queue.delete(load); stop.abort() }
        })
        return { destroy() {
            observer.unobserve(card)
            visible.delete(card)
            release()
        } }
    }
}
