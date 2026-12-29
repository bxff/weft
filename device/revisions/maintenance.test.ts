import { expect, spyOn, test } from 'bun:test'
import * as offline from './offline'
import { Stream } from './stream'

// No encrypted saves, local storage or network. Advance only the scheduler
// and let the test decide when a peer check completes.
function scheduler(large = false) {
    const stop = new AbortController(), checks: string[] = [], checkpoints: string[] = []
    let release: (() => void) | undefined
    const timer = spyOn(offline, 'pause').mockImplementation((signal, ms) => new Promise(resolve => {
        if (large) expect([1200, 3000]).toContain(ms)
        else expect(ms).toBe(1200)
        expect(release).toBeUndefined()
        const finish = () => {
            signal.removeEventListener('abort', finish)
            release = undefined
            resolve()
        }
        release = finish
        signal.addEventListener('abort', finish, { once: true })
    }))
    const last = { tag: 'a' }
    const stream: Stream = Object.assign(Object.create(Stream.prototype), {
        connection: large ? { editor: true } : {}, stop, signal: stop.signal, last,
        checkpoints: 0, sealedSinceCheckpoint: large ? 1024 * 1024 : 0,
        state: { tag: () => last.tag, count: () => 1, reduced: () => false, free() {} }, vault: { free() {} },
        async verifyPeers() { checks.push(last.tag) },
        async checkpoint() { checkpoints.push(last.tag) },
    })
    return {
        stream, checks, checkpoints,
        queue(tag: string) { last.tag = tag; stream.maintain() },
        scheduled: () => !!release,
        async tick() { expect(release).toBeDefined(); release!(); await Bun.sleep(0) },
        close() { stream.close(); timer.mockRestore() },
    }
}

test('maintenance coalesces a burst and serializes the next selection during a check', async () => {
    const s = scheduler()
    try {
        s.queue('a')
        s.queue('b')
        s.queue('b')
        await s.tick()
        expect(s.checks).toEqual(['b'])
        expect(s.checkpoints).toEqual(['b'])
        const check = Promise.withResolvers<void>()
        s.stream.verifyPeers = async () => { await check.promise; return undefined }
        s.queue('c')
        await s.tick()
        s.queue('d')
        s.queue('e')
        expect(s.scheduled()).toBe(false)
        check.resolve()
        await Bun.sleep(0)
        await s.tick()
        expect(s.checkpoints).toEqual(['b', 'e'])
        expect(s.scheduled()).toBe(false)
    } finally { s.close() }
})

test('a failed check backs off until a later exchange without polling', async () => {
    const s = scheduler()
    const clock = spyOn(Date, 'now').mockReturnValue(0)
    try {
        const verify = s.stream.verifyPeers
        s.stream.verifyPeers = async () => { throw Error('offline') }
        s.queue('a')
        await s.tick()
        s.queue('a')
        expect(s.scheduled()).toBe(false)
        s.stream.verifyPeers = verify
        clock.mockReturnValue(60_000)
        s.queue('a')
        await s.tick()
        expect(s.checkpoints).toEqual(['a'])
    } finally { clock.mockRestore(); s.close() }
})

test('closing cancels pending and in-flight checks, including the queued follow-up', async () => {
    for (const active of [false, true]) {
        const s = scheduler()
        try {
            const check = Promise.withResolvers<void>()
            let current: AbortSignal | undefined
            s.stream.verifyPeers = async signal => { current = signal; await check.promise; return undefined }
            s.queue('a')
            if (active) await s.tick()
            s.queue('b')
            s.stream.close()
            if (active) expect(current?.aborted).toBe(true)
            check.resolve()
            await Bun.sleep(0)
            expect(s.scheduled()).toBe(false)
            expect(s.checkpoints).toEqual([])
        } finally { s.close() }
    }
})

test('an unresolved peer disagreement stays held and backs off without a checkpoint', async () => {
    const s = scheduler()
    try {
        s.stream.verifyPeers = async () => {
            Object.assign(s.stream, { mismatch: true })
            return 'conflict'
        }
        s.queue('a')
        await s.tick()
        s.queue('a')
        expect(s.stream.disagreement).toBe(true)
        expect(s.scheduled()).toBe(false)
        expect(s.checkpoints).toEqual([])
    } finally { s.close() }
})

test('a failed upload cancels its other workers before the trailing pass', async () => {
    const s = scheduler()
    try {
        let active: AbortSignal | undefined
        s.stream.checkpoint = async signal => {
            active = signal
            s.queue('b')
            throw Error('upload failed')
        }
        s.queue('a')
        await s.tick()
        expect(active?.aborted).toBe(true)
        expect(s.scheduled()).toBe(true)
    } finally { s.close() }
})

test('a history that needs original saves still checks each peer selection without checkpoint work', async () => {
    const s = scheduler()
    let repairs = 0
    try {
        Object.assign(s.stream.log, { held: () => false, can_checkpoint: () => false, count: () => 256 })
        Object.assign(s.stream, {
            unsaved: new Map(), checkpoints: 0, checkpoint: Stream.prototype.checkpoint,
            async unchanged() { repairs++; return false },
        })
        for (const tag of ['a', 'b']) {
            s.queue(tag)
            await s.tick()
        }
        expect(s.checks).toEqual(['a', 'b'])
        expect(repairs).toBe(0)
    } finally { s.close() }
})

test('a selection changed during the local repair check is never sealed', async () => {
    const last = { tag: 'a' }
    const stream: Stream = Object.assign(Object.create(Stream.prototype), {
        connection: {}, signal: new AbortController().signal, last, unsaved: new Map(), checkpoints: 0,
        state: { held: () => false, can_checkpoint: () => true, count: () => 256, tag: () => last.tag },
        async unchanged() { last.tag = 'b'; return true },
    })
    await stream.checkpoint()
    expect(last.tag).toBe('b')
})

test('a new selection interrupts an optional large checkpoint, including during upload', async () => {
    const s = scheduler(true)
    try {
        s.queue('a')
        await s.tick()
        expect(s.checks).toEqual(['a'])
        expect(s.checkpoints).toEqual([])
        s.queue('b')
        await Bun.sleep(0)
        await s.tick()
        expect(s.checks).toEqual(['a', 'b'])
        expect(s.checkpoints).toEqual([])

        // No interrupt for an unchanged live notification.
        s.queue('b')
        const save = s.stream.checkpoint
        let interrupted = false
        s.stream.checkpoint = async signal => {
            s.queue('c')
            interrupted = !!signal?.aborted
        }
        await s.tick()
        expect(interrupted).toBe(true)
        s.stream.checkpoint = save
        await s.tick()
        await s.tick()
        expect(s.checkpoints).toEqual(['c'])
        expect(s.scheduled()).toBe(false)
    } finally { s.close() }
})
