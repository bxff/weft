import { onDestroy } from 'svelte'
import { SvelteSet } from 'svelte/reactivity'
import type { Library } from '../../../../device/revisions/client'

// Start before a card scrolls into view. Warm the rest of the grid in one
// background slot, leaving two relay slots free for jumps and fast scrolling.
export function previews(library: () => Library, online: () => boolean) {
    const nearby = new SvelteSet<Element>()
    const observer = new IntersectionObserver(entries => {
        for (const e of entries) if (e.isIntersecting) nearby.add(e.target)
        else nearby.delete(e.target)
    }, { rootMargin: '1000px 0px' })
    const recent = new Map<() => void, number>()
    let bytes = 0
    type Task = () => Promise<void>
    const priority = new Set<Task>(), background = new Set<Task>()
    let running = 0, warming = false
    function pump() {
        while (!document.hidden && running < 3) {
            const warm = !priority.size
            if (warm && (warming || bytes >= (16 << 20) || recent.size >= 512)) return
            const queue = warm ? background : priority
            const load = queue.values().next().value
            if (!load) return
            queue.delete(load)
            running++
            if (warm) warming = true
            void load().finally(() => {
                running--
                if (warm) warming = false
                pump()
            })
        }
    }
    // A tablet can replace its cover without changing the directory.
    let visible = $state(!document.hidden)
    let refresh = $state(0)
    const timer = setInterval(() => { if (!document.hidden && online()) refresh++ }, 120_000)
    let wakeTimer: ReturnType<typeof setTimeout>
    function wake() {
        clearTimeout(wakeTimer)
        if (document.hidden) { visible = false; return }
        // Resume local reads and revalidate nearby cards in the same pass.
        wakeTimer = setTimeout(() => {
            if (document.hidden) return
            visible = true
            if (online()) refresh++
        }, 100)
    }
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('pageshow', wake)
    window.addEventListener('focus', wake)
    onDestroy(() => {
        clearInterval(timer)
        clearTimeout(wakeTimer)
        document.removeEventListener('visibilitychange', wake)
        window.removeEventListener('pageshow', wake)
        window.removeEventListener('focus', wake)
        observer.disconnect()
    })

    return (node: HTMLImageElement) => {
        let id = '', owner = library(), size = 0, checked = -1
        function forget() {
            if (recent.delete(release)) bytes -= size
        }
        function keep() {
            if (id && !recent.has(release)) {
                recent.set(release, size)
                bytes += size
            }
            for (const drop of recent.keys()) {
                if (recent.size <= 512 && bytes <= (16 << 20)) break
                drop()
            }
        }
        function release() {
            forget()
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
            if (!visible) return
            const near = nearby.has(card), offline = !online()
            if (near) forget()
            else {
                keep()
                if (id || checked >= 0) return
            }
            const generation = near ? refresh : -1
            if (id && (offline || checked === generation)) return
            const stop = new AbortController()
            const doc = node.dataset.document!
            const load = async () => {
                const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)])
                try {
                    const cover = await open.cover(doc, 'prefer-online', signal)
                    if (signal.aborted) return
                    show(cover)
                    checked = near ? generation : refresh
                } catch {
                    // Keep the last verified image during a transient outage.
                }
            }
            async function hydrate() {
                if (!id) {
                    const cached = await open.cover(doc, 'local', stop.signal).catch(() => undefined)
                    if (stop.signal.aborted) return
                    show(cached)
                }
                if (!near) {
                    // A cache hit needs no network until the user approaches it.
                    if (!offline && !id && !document.hidden) await load()
                    if (!stop.signal.aborted) keep()
                } else if (!offline) {
                    priority.add(load)
                    pump()
                }
            }
            // Nearby local reads never wait behind relay transfers.
            if (near) void hydrate()
            else { background.add(hydrate); pump() }
            return () => { priority.delete(load); background.delete(hydrate); stop.abort() }
        })
        return { destroy() {
            observer.unobserve(card)
            nearby.delete(card)
            release()
        } }
    }
}
