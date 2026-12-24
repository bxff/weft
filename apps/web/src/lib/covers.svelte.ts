import { onDestroy, untrack } from 'svelte'
import { CoverRefresh } from './cover-refresh'
import { SvelteSet } from 'svelte/reactivity'
import type { Library } from '../../../../device/revisions/client'
import type { Cover } from '../../../../device/revisions/covers'

type Task = () => Promise<void>
type Probe = { doc: string; tag: string; signal: AbortSignal; queue: (fallback: boolean) => void; done: () => void }

export function previews(library: () => Library, online: () => boolean, revision: () => number) {
    const nearby = new SvelteSet<Element>()
    const observer = new IntersectionObserver(entries => {
        for (const e of entries) if (e.isIntersecting) nearby.add(e.target)
        else nearby.delete(e.target)
    }, { rootMargin: '700px 0px' })
    const recent = new Map<() => void, number>()
    const warm = new Set<Task>(), local = new Map<Task, boolean>(), remote = new Map<Task, boolean>()
    let bytes = 0, running = 0, warming = false, paperBusy = false
    function pump() {
        if (document.hidden) return
        // Warm only the small encrypted previews. Don't replay the entire
        // library or hold up a cache hit behind an in-flight PDF.
        if (!warming && bytes < 16 << 20 && recent.size < 512) {
            const read = warm.values().next().value
            if (read) {
                warm.delete(read)
                warming = true
                void read().finally(() => { warming = false; pump() })
            }
        }
        // Run at most one PDF worker or large local replay at a time.
        for (const queue of [local, remote]) for (const [draw, paper] of queue) {
            if (running >= 2) return
            if (paper && paperBusy) continue
            queue.delete(draw)
            running++
            if (paper) paperBusy = true
            void draw().finally(() => {
                running--
                if (paper) paperBusy = false
                pump()
            })
        }
    }

    // Inventory tags change on an edit even when the directory does not.
    // Batch nearby cards and only request the journal for a small miss.
    const stop = new AbortController()
    const probes = new Set<Probe>()
    let batch: ReturnType<typeof setTimeout> | undefined
    async function check() {
        batch = undefined
        const open = library()
        const cards = [...probes].filter(card => !card.signal.aborted)
        probes.clear()
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(15_000)])
        const tags = new Map(cards.filter(card => card.tag).map(card => [card.doc, [card.tag]]))
        const changed = tags.size ? await open.searchChanges(tags, signal).catch(() => undefined) : undefined
        if (signal.aborted || open !== library()) return
        const needed = cards.filter(card => !card.signal.aborted && (!card.tag || changed?.has(card.doc)))
        const sizes = needed.length ? await open.syncedSizes(signal, new Set(needed.map(card => card.doc))).catch(() => undefined) : undefined
        if (signal.aborted || open !== library()) return
        for (const card of cards) {
            if (card.signal.aborted) continue
            const size = sizes?.get(card.doc)
            if (size === undefined) card.done()
            else card.queue(size > 4 << 20)
        }
        pump()
    }
    let visible = $state(!document.hidden)
    let refresh = $state(0)
    const timer = setInterval(() => { if (!document.hidden && online()) refresh++ }, 120_000)
    let wakeTimer: ReturnType<typeof setTimeout>
    function wake() {
        clearTimeout(wakeTimer)
        if (document.hidden) { visible = false; return }
        wakeTimer = setTimeout(() => {
            if (document.hidden) return
            visible = true
            refresh++
        }, 100)
    }
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('pageshow', wake)
    window.addEventListener('focus', wake)
    onDestroy(() => {
        stop.abort()
        clearTimeout(batch)
        clearInterval(timer)
        clearTimeout(wakeTimer)
        document.removeEventListener('visibilitychange', wake)
        window.removeEventListener('pageshow', wake)
        window.removeEventListener('focus', wake)
        observer.disconnect()
    })

    return (node: HTMLImageElement) => {
        let tag = '', owner = library(), size = 0, checked = ''
        const work = new CoverRefresh()
        let completed = $state(0)
        function forget() {
            if (recent.delete(release)) bytes -= size
        }
        function keep() {
            if (size && !recent.has(release)) {
                recent.set(release, size)
                bytes += size
            }
            for (const drop of recent.keys()) {
                if (recent.size <= 512 && bytes <= 16 << 20) break
                drop()
            }
        }
        function release() {
            forget()
            if (size) URL.revokeObjectURL(node.src)
            node.removeAttribute('src')
            node.hidden = true
            tag = checked = ''
            size = 0
        }
        function show(cover?: Cover) {
            if (cover?.tag === tag) return
            release()
            if (!cover) return
            tag = cover.tag
            if (!cover.image) return // a verified blank sheet
            node.src = URL.createObjectURL(new Blob([new Uint8Array(cover.image)], { type: 'image/png' }))
            node.hidden = false
            size = cover.image.length
        }
        node.onerror = release
        const card = node.parentElement!
        observer.observe(card)
        $effect(() => {
            void completed
            const open = library()
            if (open !== owner) { work.cancel(); release(); owner = open }
            if (!visible) { work.cancel(); return }
            const near = nearby.has(card)
            if (near) forget()
            else {
                keep()
                if (tag || checked) { work.cancel(); return }
            }
            const connected = near && online()
            const generation = near ? [refresh, revision(), connected].join('/') : ''
            const scope = [near, connected].join('/')
            if (!work.request(scope, generation)) return
            if (near && checked === generation) return
            const request = new AbortController()
            const signal = request.signal
            const doc = node.dataset.document!
            let slot: Awaited<ReturnType<Library['cover']>>
            let probe: Probe | undefined, fallback = false
            function done() {
                if (!signal.aborted && work.publish(attempt)) checked = generation
                slot = undefined
                if (work.finish(attempt)) untrack(() => completed++)
            }
            async function draw(source: 'local' | 'online' | 'legacy') {
                try {
                    if (!work.publish(attempt)) return
                    // Do not delay a newer check behind import or probing. Only
                    // already-started native drawing is retained across hints.
                    let cover: Cover | undefined
                    if (source === 'legacy') cover = await slot?.fallback()
                    else {
                        const { renderCover } = await import('./cover-render')
                        if (!work.publish(attempt)) return
                        cover = await slot?.draw(source, (data, read, stop) => {
                            if (!work.startRender(attempt)) throw new DOMException('Cover check superseded', 'AbortError')
                            return renderCover(data, read, stop)
                        })
                    }
                    if (cover && !signal.aborted && work.publish(attempt)) show(cover)
                } catch { /* An incomplete book or missing asset leaves the file icon. */ }
                finally { attempt.rendering = false }
            }
            const download = async () => { await draw(fallback ? 'legacy' : 'online'); done() }
            function queue(legacy: boolean) {
                if (!work.publish(attempt)) return done()
                fallback = legacy
                remote.set(download, !!slot?.paper)
            }
            function inspect() {
                if (signal.aborted || !connected || !work.publish(attempt)) return done()
                probe = { doc, tag, signal, queue, done }
                probes.add(probe)
                batch ??= setTimeout(check, 60)
            }
            const render = async () => { await draw('local'); inspect() }
            async function hydrate() {
                slot = await open.cover(doc, signal).catch(() => undefined)
                if (signal.aborted) return
                if (!work.publish(attempt)) return done()
                show(slot?.cached)
                if (!near || !slot) { keep(); return done() }
                if (!slot.cached && slot.local) { local.set(render, slot.paper); pump() }
                else inspect()
            }
            const attempt = work.begin(scope, generation, () => {
                request.abort()
                if (probe) probes.delete(probe)
                warm.delete(hydrate)
                local.delete(render)
                remote.delete(download)
            })
            if (near) void hydrate()
            else { warm.add(hydrate); pump() }
        })
        return { destroy() {
            work.cancel()
            observer.unobserve(card)
            nearby.delete(card)
            release()
        } }
    }
}
