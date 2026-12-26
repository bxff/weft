import { onDestroy, untrack } from 'svelte'
import type { CoverRenderer, CoverSource, Library } from '../../../../device/revisions/client'
import type { Cover } from '../../../../device/revisions/covers'

type Task = () => Promise<void>
type Paint = { paper: boolean; defer(): void }
type Remote = 'large' | 'online' | CoverSource
type Probe = {
    doc: string; tag: string; upgrade: boolean; absent: boolean; paper: boolean; signal: AbortSignal
    retryCheckpoint: boolean; confirm?(): void
    changed(): Promise<void>; offer(): boolean; queue(source: Remote): void; retry(): void; done(): void
}
type Attempt = { scope: string; cancel(): void; after?: () => void }

// A folder switch destroys the old grid before its replacement finishes.
// A confirmed stale tag must stay hidden in the next grid, even offline.
const rejected = new WeakMap<Library, Map<string, string>>()

export function previews(library: () => Library, online: () => boolean, revision: () => number,
    opening: () => boolean, remaining: () => { document: string; listingRevision: string }[], moving: () => boolean) {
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
    let inspecting = 0, fetching = 0, canvas = Promise.resolve()
    const idleRender: CoverRenderer = (page, read, signal, fits) => {
        const result = canvas.then(async () => {
            signal.throwIfAborted()
            return (await import('./cover-render')).renderCover(page, read, signal, fits)
        })
        canvas = result.then(() => {}, () => {})
        return result
    }
    // Sending an existing cover doesn't allocate another visible card.
    const uploads = new Set<Task>()
    let sending = false
    const offers = new Map<string, { sent: number; reset: number }>()
    const transfers = { bytes: 64 << 20, requests: 1024, pausedUntil: 0 }
    let cooldown: ReturnType<typeof setTimeout> | undefined
    const allowance = { bytes: 64 << 20, requests: 1024 }
    const stop = new AbortController()
    let bytes = 0, running = 0, warming = 0, paperBusy = false
    let background: Paint | undefined
    let quiet = false, resume: ReturnType<typeof setTimeout>
    function pause() {
        quiet = false
        clearTimeout(resume)
        resume = setTimeout(() => { quiet = true; pump() }, 500)
    }
    function spare(): boolean {
        return fetching + Number(sending) + Number(!!background) + inspecting < 4
    }
    let suspended = false
    function pump() {
        if (suspended || stop.signal.aborted || document.hidden) return
        // Cheap encrypted cache hits need neither a PDF worker nor a
        // notebook read. Keep looking past cold books for warm images.
        while (warming < 4) {
            const read = warm.values().next().value
            if (!read) break
            warm.delete(read)
            warming++
            void read().finally(() => { warming--; pump() })
        }
        distantChecks.schedule()
        for (const queue of [local, remote, later]) {
            const idle = queue === later
            if (idle && (!quiet || background || !spare() || nearbyChecks.busy())) break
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
        if (!quiet || nearbyChecks.busy() || running >= 2) return
        // A slow PUT must not take the only background paint slot.
        if (transfers.pausedUntil > Date.now()) {
            if (uploads.size && !cooldown)
                cooldown = setTimeout(() => { cooldown = undefined; pump() }, transfers.pausedUntil - Date.now())
        } else if (!sending && spare()) {
            const upload = uploads.values().next().value
            if (upload) {
                uploads.delete(upload)
                sending = true
                void upload().finally(() => { sending = false; pump() })
            }
        }
        for (const request of readAhead) {
            if (!spare()) break
            readAhead.delete(request)
            fetching++
            void request().finally(() => { fetching--; pump() })
        }
    }

    // A request for several cards belongs to all of them. One disappearing
    // card must not cancel its neighbours, but the last one releases the fetch.
    const lookups = new Set<AbortController>()
    function checks(idle: boolean) {
        const pending = new Set<Probe>()
        let batch: ReturnType<typeof setTimeout> | undefined
        let checking = false
        function schedule() {
            if (suspended || !pending.size || batch || checking || stop.signal.aborted || document.hidden) return
            if (idle && (!quiet || !spare())) return
            batch = setTimeout(check, 60)
        }
        async function check() {
            batch = undefined
            if (suspended || idle && (!quiet || !spare()) || document.hidden || !pending.size) return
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
            const useCover = new Map<string, CoverSource>()
            const dispatched = new Set<Probe>()
            let sizes: Map<string, number> | undefined, changed: Set<string> | undefined
            function canRequest() {
                if (!idle) return true
                if (allowance.bytes <= 0 || allowance.requests <= 0) return false
                allowance.requests--
                return true
            }
            checking = true
            lookups.add(request)
            if (idle) inspecting++
            let failed = false
            try {
                if (cards[0]!.tag) {
                    if (!canRequest()) return
                    const tags = new Map(cards.map(card => [card.doc, [card.tag]]))
                    changed = await open.changedCovers(tags, signal, hints)
                    if (signal.aborted || open !== library()) return
                    // A held stream is omitted entirely. Only an explicit
                    // match authorizes a local retry of an old tag. Start it
                    // now, independent of another card's size request.
                    for (const card of cards) {
                        if (card.signal.aborted) continue
                        const needed = hints.needed.has(card.doc)
                        if (card.confirm && (needed || hints.available.has(card.doc))) {
                            dispatched.add(card)
                            card.confirm()
                        } else if (needed && card.offer()) dispatched.add(card)
                    }
                    await Promise.all(cards.map(card => !card.signal.aborted && changed?.has(card.doc) ? card.changed() : undefined))
                }
                const needed = cards.filter(card => !card.signal.aborted && !dispatched.has(card) &&
                    (!card.tag || card.upgrade || changed?.has(card.doc) ||
                        card.absent && (hints.available.has(card.doc) || card.retryCheckpoint && hints.needed.has(card.doc))))
                if (needed.length && canRequest())
                    sizes = await open.syncedSizes(signal, new Set(needed.map(card => card.doc)), useCover)
            } catch { failed = true }
            finally {
                lookups.delete(request)
                checking = false
                if (idle) inspecting--
                for (const card of cards) {
                    card.signal.removeEventListener('abort', leave)
                    if (card.signal.aborted || dispatched.has(card)) continue
                    if (open !== library()) { card.done(); continue }
                    if (request.signal.aborted) { pending.add(card); continue }
                    if (failed || signal.aborted) { card.retry(); continue }
                    const size = sizes?.get(card.doc)
                    if (size === undefined) { card.done(); continue }
                    const hint = useCover.get(card.doc)
                    const source = size <= 4 << 20 ? hint ?? 'online'
                        : !card.paper && (hint === 'checkpoint' || hint === 'prior') ? hint : 'large'
                    if (source === 'large' && card.absent && !changed?.has(card.doc) && !hints.available.has(card.doc)) {
                        card.done()
                        continue
                    }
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
    // A stalled warm inventory must not consume the cold cards' deadline.
    function inventories(idle: boolean) {
        const warm = checks(idle), cold = checks(idle)
        return {
            forTag: (tag: string) => tag ? warm : cold,
            schedule() { cold.schedule(); warm.schedule() },
            busy: () => warm.busy() || cold.busy(),
        }
    }
    const nearbyChecks = inventories(false), distantChecks = inventories(true)
    // Keep in-flight paints and their URLs. Cancel lightweight lookups
    // during a move and requeue the still-visible cards without a new render.
    $effect(() => {
        suspended = moving()
        if (suspended) for (const request of lookups) request.abort()
        else untrack(() => { nearbyChecks.schedule(); pump() })
    })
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
        clearTimeout(cooldown)
        observer.disconnect()
    })

    function track(doc: string, node?: HTMLImageElement) {
        let tag = '', input: string | undefined, owner = library(), size = 0, checked = ''
        let superseded: string | undefined
        let active: Attempt | undefined
        let near = $state(false)
        const card = node?.parentElement
        if (card) {
            nearby.set(card, value => { near = value })
            observer.observe(card)
        }
        function forget() {
            if (recent.delete(release)) bytes -= size
        }
        function keep() {
            if (node && !node.hidden && size && !recent.has(release)) {
                recent.set(release, size)
                bytes += size
            }
            // Limit retained URLs, not the number of documents prepared.
            for (const drop of recent.keys()) {
                if (recent.size <= 512 && bytes <= 16 << 20) break
                drop()
            }
        }
        function release() {
            forget()
            if (node) {
                if (size) URL.revokeObjectURL(node.src)
                node.removeAttribute('src')
                node.hidden = true
            }
            tag = checked = ''
            input = undefined
            size = 0
        }
        function show(cover?: Cover) {
            const displayed = !node || !node.hidden || !size
            if (displayed && cover?.input && cover.input === input) {
                tag = cover.tag
                return
            }
            if (displayed && cover?.tag === tag && cover.input === input && (cover.image?.length ?? 0) === size) return
            release()
            if (!cover) return
            tag = cover.tag
            input = cover.input
            if (!cover.image) return // a verified blank sheet
            size = cover.image.length
            // A distant upload can wait behind a slow connection. Charge the
            // URL now, and leave excess cards encrypted until they come near.
            if (node && (near || recent.size < 512 && bytes + size <= 16 << 20)) {
                node.src = URL.createObjectURL(new Blob([new Uint8Array(cover.image)], { type: 'image/png' }))
                node.hidden = false
                if (!near) keep()
            }
        }
        if (node) node.onerror = release

        function start(open: Library, foreground: boolean, connected: boolean, scope: string, generation: string) {
            if (open === owner && active?.scope === scope) {
                // A hint about another document must not starve a slow
                // read or render. coverSlot checks the real local epoch on save.
                active.after = () => start(open, foreground, connected, scope, generation)
                return
            }
            active?.cancel()
            if (open !== owner) { release(); superseded = undefined; owner = open }
            if (!scope) return
            superseded = rejected.get(open)?.get(doc)
            function sentCount() {
                const offer = offers.get(doc + '/' + tag)
                return offer && offer.reset > performance.now() ? offer.sent : 0
            }
            function eligible() {
                return !!(size && input && tag && connected && online() && !constrained() &&
                    transfers.requests > 0 && transfers.bytes >= size && sentCount() < 2)
            }
            if (foreground) forget()
            else keep()
            if (checked === generation) return
            const request = new AbortController()
            const signal = request.signal
            let slot: Awaited<ReturnType<Library['cover']>>
            let probe: Probe | undefined, source: Remote, upgrade = false, replacing = false
            let confirmedTag: string | undefined
            let retry: ReturnType<typeof setTimeout> | undefined, failures = 0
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
                if (probe) probes.forTag(probe.tag).pending.delete(probe)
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
                slot = undefined
                active = undefined
                if (replacing && (!attempt.after || superseded === tag)) release()
                checked = generation
                if (!foreground) keep()
                attempt.after?.()
            }
            async function draw(source: 'local' | Remote) {
                try {
                    const cover = source === 'large' || source === 'offered' || source === 'preferred' || source === 'prior'
                        ? await slot?.fallback(source)
                        : await slot?.draw(source, foreground ? (await import('./cover-render')).renderCover : idleRender, confirmedTag)
                    if (cover && !signal.aborted && cover.tag !== rejected.get(open)?.get(doc)) {
                        rejected.get(open)?.delete(doc)
                        upgrade = false
                        replacing = false
                        superseded = undefined
                        if (!attempt.after) show(cover)
                        return true
                    }
                } catch { /* Leave the placeholder for an unavailable book. */ }
            }
            async function download() {
                const fresh = await draw(source)
                // Only a cheap sheet can replace a damaged or withdrawn offer.
                // Requeue it through the normal paint and download limits.
                if (!fresh && !signal.aborted && !attempt.after && source === 'preferred') queue('online')
                else if (!fresh && !signal.aborted && !attempt.after && source === 'prior') queue('checkpoint')
                else if (fresh && !attempt.after && (source === 'online' || source === 'checkpoint') && eligible()) inspect()
                else done()
            }
            function queue(next: Remote) {
                source = next
                if (!foreground && (allowance.bytes <= 0 || allowance.requests <= 0)) return done()
                const page = source === 'online' || source === 'checkpoint'
                if (!foreground && (!page || !slot?.paper)) {
                    readAhead.add(download)
                    return
                }
                const pending = foreground ? remote : later
                pending.set(download, { paper: page && !!slot?.paper, defer })
            }
            async function upload() {
                if (!visible || !eligible() || signal.aborted || !slot) return done()
                const key = doc + '/' + tag
                const count = sentCount()
                // A canceled PUT may already have reached the server.
                // Charge it on dispatch, even if a wake cancels this card.
                const sent = () => offers.set(key, { sent: count + 1, reset: performance.now() + 30_000 })
                const outcome = await slot.offer(tag, transfers, sent).catch(() => 'retry')
                if (signal.aborted) return
                // Recheck the relay before resending. A lost acknowledgment
                // can still mean that another browser can read this cover.
                if (outcome === 'retry' && eligible()) return retryCheck()
                done()
            }
            function offer() {
                if (signal.aborted || !eligible()) return false
                uploads.add(upload)
                return true
            }
            function retryCheck() {
                if (attempt.after || signal.aborted || !connected || !online() || failures >= 2) return done()
                if (replacing) release()
                retry = setTimeout(inspect, ++failures === 1 ? 900 : 3000)
            }
            function inspect() {
                // Both notebooks and PDFs can receive a late cover from
                // another browser, even when the card stays offscreen.
                if (signal.aborted || !connected || !foreground && (allowance.bytes <= 0 || allowance.requests <= 0))
                    return done()
                probe = {
                    doc, tag, upgrade, signal, queue, done, offer, retry: retryCheck, paper: !!slot?.paper,
                    absent: !!tag && !size && !input,
                    retryCheckpoint: !slot?.paper && slot?.cached?.deferred !== 'oversized',
                    confirm: slot?.local && slot.cached?.deferred === 'unverified' && !confirmedTag
                        ? () => { confirmedTag = tag; queueLocal() } : undefined,
                    async changed() {
                        superseded = tag
                        if (!rejected.has(open)) rejected.set(open, new Map())
                        rejected.get(open)!.set(doc, tag)
                        replacing = true
                        await slot?.expire(tag)
                    },
                }
                const batch = probes.forTag(tag)
                batch.pending.add(probe)
                batch.schedule()
            }
            async function render() {
                const saved = await draw('local')
                // A newer hint defers painting until we re-read the saved
                // slot. Do not ask for a remote fallback with an empty tag.
                if (saved && attempt.after) done()
                else inspect()
            }
            function queueLocal() {
                const pending = foreground ? local : later
                pending.set(render, { paper: !!slot?.paper, defer })
                pump()
            }
            async function hydrate() {
                slot = await open.cover(doc, signal, foreground ? undefined : allowance).catch(() => undefined)
                if (signal.aborted) return
                replacing = !!slot?.local && !!size && tag === slot.previousTag
                if (!replacing) show(slot?.cached?.tag === superseded ? undefined : slot?.cached)
                if (!slot) return done()
                upgrade = slot.upgrade
                // A relay miss has no sheet fingerprint. A local encoder
                // or file read that failed earlier still deserves a retry.
                // The attachment cap applies only to a network reader.
                const deferred = slot.cached?.deferred
                if (slot.local && (!deferred || deferred === 'oversized') && (!superseded || slot.cached?.tag !== superseded) &&
                    (upgrade || !slot.cached?.image && !slot.cached?.input)) {
                    queueLocal()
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
            const generation = scope + '/' + checkedRevision + '/' + limited
            untrack(() => start(open, foreground, connected, scope, generation))
        })
        return { destroy() {
            active?.cancel()
            if (card) {
                observer.unobserve(card)
                nearby.delete(card)
            }
            if (node) node.onerror = null
            release()
        } }
    }

    // Books outside the open folder use the same idle queue and encrypted
    // cache. They don't get DOM nodes, object URLs, or a second work budget.
    const other = new Map<string, { listing: string; dispose(): void }>()
    $effect(() => {
        const wanted = new Map<string, string>()
        if (visible && !limited && online())
            for (const item of remaining()) wanted.set(item.document, item.listingRevision)
        for (const [id, task] of other) {
            if (wanted.get(id) === task.listing) { wanted.delete(id); continue }
            task.dispose()
            other.delete(id)
        }
        for (const [id, listing] of wanted)
            other.set(id, { listing, dispose: $effect.root(() => track(id).destroy) })
    })
    onDestroy(() => { for (const task of other.values()) task.dispose() })

    return (node: HTMLImageElement) => track(node.dataset.document!, node)
}
