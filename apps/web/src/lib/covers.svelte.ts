import { onDestroy, untrack } from 'svelte'
import type { CoverRenderer, Library } from '../../../../device/revisions/client'
import type { Cover } from '../../../../device/revisions/covers'

type Task = () => Promise<void>
type Paint = { paper: boolean; defer(): void }
type Remote = 'large' | 'offered' | 'online' | 'checkpoint'
type Probe = {
    doc: string; tag: string; upgrade: boolean; absent: boolean; signal: AbortSignal
    changed(): void; offer(): boolean; queue(source: Remote): void; done(): void
}
type Attempt = { scope: string; cancel(): void; after?: () => void }

export function previews(library: () => Library, online: () => boolean, revision: () => number, opening: () => boolean) {
    // A missing member in a reactive Set subscribes to every insertion.
    // Scrolling one card into view should only wake that card.
    const nearby = new Map<Element, (near: boolean) => void>()
    const observer = new IntersectionObserver(entries => {
        for (const e of entries) nearby.get(e.target)?.(e.isIntersecting)
    }, { rootMargin: '700px 0px' })
    const recent = new Map<() => void, number>()
    const warm = new Set<Task>(), local = new Map<Task, Paint>(), remote = new Map<Task, Paint>()
    const later = new Map<Task, Paint>()
    // One slow network response must not hold up all the other distant cards.
    // Share four network slots across all idle work and serialize idle paints.
    const readAhead = new Set<Task>()
    let fetching = 0, canvas = Promise.resolve()
    const idleRender: CoverRenderer = (page, read, signal, fits) => {
        const result = canvas.then(async () => {
            signal.throwIfAborted()
            return (await import('./cover-render')).renderCover(page, read, signal, fits)
        })
        canvas = result.then(() => {}, () => {})
        return result
    }
    // Sending an existing cover doesn't allocate another visible card.
    const uploads = new Map<Task, Paint>()
    const offers = new Map<string, number>()
    const transfers = { bytes: 4 << 20, requests: 32 }
    const allowance = { bytes: 64 << 20, requests: 1024 }
    const stop = new AbortController()
    let bytes = 0, running = 0, warming = 0, paperBusy = false
    let background: Paint | undefined
    let quiet = false, resume: ReturnType<typeof setTimeout>
    const room = () => bytes < 16 << 20 && recent.size < 512
    function pause() {
        quiet = false
        clearTimeout(resume)
        resume = setTimeout(() => { quiet = true; pump() }, 500)
    }
    function spare(): boolean {
        return fetching + Number(!!background) + Number(distantChecks.busy()) < 4
    }
    function pump() {
        if (stop.signal.aborted || document.hidden) return
        // Cheap encrypted cache hits need neither a PDF worker nor a
        // notebook read. Keep looking past cold books for warm images.
        while (warming < 4 && room()) {
            const read = warm.values().next().value
            if (!read) break
            warm.delete(read)
            warming++
            void read().finally(() => { warming--; pump() })
        }
        distantChecks.schedule()
        for (const queue of [local, remote, uploads, later]) {
            const idle = queue === later || queue === uploads
            if (idle && (!quiet || background || !spare() || nearbyChecks.busy() || queue === later && !room())) break
            for (const [draw, task] of queue) {
                const { paper } = task
                if (running >= 2 || paper && background?.paper) {
                    background?.defer()
                    return
                }
                if (paper && paperBusy) continue
                queue.delete(draw)
                running++
                if (paper) paperBusy = true
                if (idle) background = task
                void draw().finally(() => {
                    running--
                    if (paper) paperBusy = false
                    if (idle) background = undefined
                    pump()
                })
                if (idle) break
            }
        }
        if (!quiet || !room() || nearbyChecks.busy() || running >= 2) return
        for (const request of readAhead) {
            if (!spare()) break
            readAhead.delete(request)
            fetching++
            void request().finally(() => { fetching--; pump() })
        }
    }

    // A request for several cards belongs to all of them. One disappearing
    // card must not cancel its neighbours, but the last one releases the fetch.
    function checks(idle: boolean) {
        const pending = new Set<Probe>()
        let batch: ReturnType<typeof setTimeout> | undefined
        let checking = false
        function schedule() {
            if (!pending.size || batch || checking || stop.signal.aborted || document.hidden) return
            if (idle && (!quiet || !room() || !spare())) return
            batch = setTimeout(check, 60)
        }
        async function check() {
            batch = undefined
            if (idle && (!quiet || !room()) || document.hidden || !pending.size) return
            const open = library()
            const cards = [...pending].slice(0, 256)
            const request = new AbortController()
            const signal = AbortSignal.any([request.signal, stop.signal, AbortSignal.timeout(15_000)])
            let remaining = cards.length
            const leave = () => { if (!--remaining) request.abort() }
            for (const card of cards) {
                pending.delete(card)
                card.signal.addEventListener('abort', leave)
            }
            const hints = { needed: new Set<string>(), available: new Set<string>() }
            const useCover = new Map<string, 'offered' | 'checkpoint'>()
            let sizes: Map<string, number> | undefined, changed: Set<string> | undefined
            function canRequest() {
                if (!idle) return true
                if (allowance.bytes <= 0 || allowance.requests <= 0) return false
                allowance.requests--
                return true
            }
            checking = true
            try {
                const tags = new Map(cards.filter(card => card.tag).map(card => [card.doc, [card.tag]]))
                // A failed tag lookup must not also stall unrelated cold cards.
                if (tags.size && canRequest()) {
                    try { changed = await open.changedCovers(tags, signal, hints) }
                    catch { hints.needed.clear(); hints.available.clear() }
                }
                if (signal.aborted || open !== library()) return
                for (const card of cards)
                    if (!card.signal.aborted && changed?.has(card.doc)) card.changed()
                const needed = cards.filter(card => !card.signal.aborted &&
                    (!card.tag || card.upgrade || changed?.has(card.doc) || card.absent && hints.available.has(card.doc)))
                if (needed.length && canRequest())
                    sizes = await open.syncedSizes(signal, new Set(needed.map(card => card.doc)), useCover)
            } catch { /* A future inventory check can retry. */ }
            finally {
                checking = false
                for (const card of cards) {
                    card.signal.removeEventListener('abort', leave)
                    if (card.signal.aborted) continue
                    if (!signal.aborted && open === library() && hints.needed.has(card.doc) && card.offer()) continue
                    const size = sizes?.get(card.doc)
                    if (size === undefined || signal.aborted || open !== library()) { card.done(); continue }
                    const source = size > 4 << 20 ? 'large' : useCover.get(card.doc) ?? 'online'
                    if ((source === 'large' || source === 'offered') && card.upgrade && !changed?.has(card.doc)) card.done()
                    else card.queue(source)
                }
                schedule()
                pump()
            }
        }
        stop.signal.addEventListener('abort', () => { clearTimeout(batch); pending.clear() })
        return { pending, schedule, busy: () => checking || !!batch }
    }
    const nearbyChecks = checks(false), distantChecks = checks(true)
    const network = (navigator as Navigator & {
        connection?: EventTarget & { saveData?: boolean; effectiveType?: string }
    }).connection
    const constrained = () => !!network?.saveData || !!network?.effectiveType?.includes('2g')
    let limited = $state(constrained())
    network?.addEventListener?.('change', () => { limited = constrained() }, { signal: stop.signal })
    let visible = $state(!document.hidden)
    let refresh = $state(0)
    // A single stroke can announce a local write, a new size and a receipt.
    // Batch only cover checks. Opening a book or waking a tab is immediate.
    let checkedRevision = $state(untrack(revision))
    let burst = 0
    $effect(() => {
        const next = revision()
        if (next === untrack(() => checkedRevision)) return
        const now = performance.now()
        if (!burst) burst = now
        const timer = setTimeout(() => {
            burst = 0
            checkedRevision = next
        }, Math.min(400, Math.max(0, burst + 2000 - now)))
        return () => clearTimeout(timer)
    })
    const timer = setInterval(() => { if (!document.hidden && online()) refresh++ }, 120_000)
    let wakeTimer: ReturnType<typeof setTimeout>
    function wake() {
        clearTimeout(wakeTimer)
        if (document.hidden) { visible = false; return }
        wakeTimer = setTimeout(() => {
            if (document.hidden) return
            visible = true
            burst = 0
            checkedRevision = revision()
            refresh++
            pause()
        }, 100)
    }
    pause()
    for (const event of ['scroll', 'pointerdown', 'keydown'])
        window.addEventListener(event, pause, { capture: true, passive: true, signal: stop.signal })
    document.addEventListener('visibilitychange', wake, { signal: stop.signal })
    window.addEventListener('pageshow', wake, { signal: stop.signal })
    window.addEventListener('focus', wake, { signal: stop.signal })
    onDestroy(() => {
        stop.abort()
        clearInterval(timer)
        clearTimeout(wakeTimer)
        clearTimeout(resume)
        observer.disconnect()
    })

    return (node: HTMLImageElement) => {
        let tag = '', input: string | undefined, owner = library(), size = 0, checked = ''
        let superseded: string | undefined, localSource = false
        let active: Attempt | undefined
        let near = $state(false)
        const card = node.parentElement!
        nearby.set(card, value => { near = value })
        observer.observe(card)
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
            input = undefined
            size = 0
        }
        function show(cover?: Cover) {
            if (cover?.input && cover.input === input) {
                tag = cover.tag
                return
            }
            if (cover?.tag === tag && cover.input === input && (cover.image?.length ?? 0) === size) return
            release()
            if (!cover) return
            tag = cover.tag
            input = cover.input
            if (!cover.image) return // a verified blank sheet
            node.src = URL.createObjectURL(new Blob([new Uint8Array(cover.image)], { type: 'image/png' }))
            node.hidden = false
            size = cover.image.length
        }
        node.onerror = release

        function start(open: Library, foreground: boolean, connected: boolean, scope: string, generation: string) {
            if (open === owner && active?.scope === scope) {
                // A hint about another document must not starve a slow
                // read or render. coverSlot checks the real local epoch on save.
                active.after = () => start(open, foreground, connected, scope, generation)
                return
            }
            active?.cancel()
            if (open !== owner) { release(); superseded = undefined; localSource = false; owner = open }
            if (!scope) return
            const doc = node.dataset.document!
            function eligible() {
                return !!(localSource && size && input && tag && connected && online() && !constrained() &&
                    transfers.requests > 0 && transfers.bytes >= size && (offers.get(doc + '/' + tag) ?? 0) < 2)
            }
            if (foreground) forget()
            else {
                keep()
                if (tag && size && !eligible()) return
            }
            if (checked === generation) return
            const request = new AbortController()
            const signal = request.signal
            let slot: Awaited<ReturnType<Library['cover']>>
            let probe: Probe | undefined, source: Remote, upgrade = false, replacing = false
            let retry: ReturnType<typeof setTimeout> | undefined
            const probes = foreground ? nearbyChecks : distantChecks
            function defer() {
                if (active !== attempt) return
                pause()
                attempt.cancel()
                start(open, foreground, connected, scope, generation)
            }
            const attempt: Attempt = { scope, cancel() {
                active = undefined
                request.abort()
                if (replacing) release()
                if (probe) probes.pending.delete(probe)
                warm.delete(hydrate)
                local.delete(render)
                remote.delete(download)
                readAhead.delete(download)
                later.delete(render)
                later.delete(download)
                clearTimeout(retry)
                uploads.delete(upload)
            } }
            active = attempt
            function done() {
                if (active !== attempt) return
                if (replacing && superseded) void slot?.expire(superseded).catch(() => {})
                slot = undefined
                active = undefined
                if (replacing && (!attempt.after || superseded === tag)) release()
                checked = generation
                if (!foreground) keep()
                attempt.after?.()
            }
            async function draw(source: 'local' | Remote) {
                try {
                    const cover = source === 'large' || source === 'offered' ? await slot?.fallback(source) :
                        await slot?.draw(source, foreground ? (await import('./cover-render')).renderCover : idleRender)
                    if (cover && !signal.aborted) {
                        upgrade = false
                        replacing = false
                        superseded = undefined
                        if (!attempt.after) show(cover)
                        return true
                    }
                } catch { /* Leave the placeholder for an unavailable book. */ }
            }
            async function download() { await draw(source); done() }
            function queue(next: Remote) {
                source = next
                if (!foreground && (allowance.bytes <= 0 || allowance.requests <= 0)) return done()
                const page = source === 'online' || source === 'checkpoint'
                if (!foreground && page && !slot?.paper) {
                    readAhead.add(download)
                    return
                }
                const pending = foreground ? remote : later
                pending.set(download, { paper: page && !!slot?.paper, defer })
            }
            async function upload() {
                if (!visible || !eligible() || signal.aborted || !slot) return done()
                const key = doc + '/' + tag
                const count = offers.get(key) ?? 0
                // A canceled PUT may already have reached the server.
                // Charge it on dispatch, even if a wake cancels this card.
                const sent = () => offers.set(key, count + 1)
                const outcome = await slot.offer(tag, transfers, sent).catch(() => 'retry')
                if (signal.aborted) return
                if (outcome === 'stored') offers.set(key, 2)
                if (outcome === 'retry') {
                    offers.set(key, count + 1)
                    if (eligible()) {
                        retry = setTimeout(() => {
                            if (!offer()) done()
                            else pump()
                        }, 1500)
                        return
                    }
                }
                done()
            }
            function offer() {
                if (signal.aborted || !eligible()) return false
                uploads.set(upload, { paper: false, defer })
                return true
            }
            function inspect() {
                // Both notebooks and PDFs can receive a late cover from
                // another browser, even when the card stays offscreen.
                const opportunity = !size && !input || eligible()
                if (signal.aborted || !connected || !foreground && (!!tag && !upgrade && !opportunity ||
                    allowance.bytes <= 0 || allowance.requests <= 0)) return done()
                probe = { doc, tag, upgrade, signal, queue, done, offer, absent: !!tag && !size && !input, changed() {
                    superseded = tag
                    replacing = true
                } }
                probes.pending.add(probe)
                probes.schedule()
            }
            async function render() {
                const saved = await draw('local')
                // A newer hint defers painting until we re-read the saved
                // slot. Do not ask for a remote fallback with an empty tag.
                if (saved && attempt.after) done()
                else inspect()
            }
            async function hydrate() {
                slot = await open.cover(doc, signal, foreground ? undefined : allowance).catch(() => undefined)
                if (signal.aborted) return
                localSource = !!slot?.local
                replacing = !!slot?.local && !!size && tag === slot.previousTag
                if (!replacing) show(slot?.cached?.tag === superseded ? undefined : slot?.cached)
                if (!slot) return done()
                upgrade = slot.upgrade
                if ((!slot.cached || upgrade) && slot.local) {
                    const pending = foreground ? local : later
                    pending.set(render, { paper: slot.paper, defer })
                    pump()
                } else inspect()
            }
            if (foreground) void hydrate()
            else { warm.add(hydrate); pump() }
        }
        $effect(() => {
            const open = library()
            const enabled = visible && !opening()
            const foreground = near
            const connected = enabled && online() && (foreground || !limited)
            const scope = enabled ? [refresh, foreground, connected].join('/') : ''
            // A visible card stays online in data saver. Recheck the offer
            // when the restriction ends, without interrupting its current read.
            const generation = foreground ? scope + '/' + checkedRevision + '/' + limited : scope
            untrack(() => start(open, foreground, connected, scope, generation))
        })
        return { destroy() {
            active?.cancel()
            observer.unobserve(card)
            nearby.delete(card)
            release()
        } }
    }
}
