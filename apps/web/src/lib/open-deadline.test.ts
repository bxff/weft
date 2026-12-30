import { afterEach, beforeEach, expect, test, vi } from 'bun:test'
import { openNotebookWithDeadline, openLibraryWithDeadline, type ReplayProgress } from './open-deadline'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

function pending() {
    const stop = new AbortController()
    let progress!: () => void, finish!: () => void
    let replay!: ReplayProgress
    const verified = (count: number, stream = 'main') => replay.verified?.(stream, count)
    const open = openNotebookWithDeadline(stop, stop.signal, (step, observer) => {
        progress = step
        replay = observer
        return new Promise<void>(resolve => { finish = resolve })
    })
    return { stop, progress, verified, finish, open, replay }
}

test('verified replay and completed editor work extend a cold open without retaining a timer', async () => {
    const { stop, progress, verified, finish, open, replay } = pending()
    expect(replay.inputTurn).toBeFunction()
    vi.advanceTimersByTime(19_000)
    for (let n = 1; n <= 10_000; n++) verified(n)
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(19_000)
    verified(1, 'catalogue')
    vi.advanceTimersByTime(19_000)
    verified(1, 'branch')
    vi.advanceTimersByTime(19_000)
    progress()
    vi.advanceTimersByTime(19_000)
    finish()
    await open
    expect(replay.verified).toBeUndefined()
    expect(replay.inputTurn).toBeUndefined()
    expect(replay.object).toBeUndefined()
    progress()
    verified(10_001)
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(130_000)
    expect(stop.signal.aborted).toBe(false)
})

test('replaying the same local prefix on fallback does not renew a stalled open', async () => {
    const { stop, verified, open } = pending()
    vi.advanceTimersByTime(10_000)
    verified(10)
    vi.advanceTimersByTime(19_999)
    verified(2)
    verified(10)
    expect(stop.signal.aborted).toBe(false)
    vi.advanceTimersByTime(1)
    await expect(open).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(vi.getTimerCount()).toBe(0)
})

test('one encrypted save can take longer than the idle window to arrive and verify', async () => {
    const { stop, replay, verified, finish, open } = pending()
    for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(15_000)
        replay.transferred?.()
    }
    vi.advanceTimersByTime(15_000)
    verified(1)
    finish()
    await open
    expect(stop.signal.aborted).toBe(false)
    expect(replay).toEqual({})
    expect(vi.getTimerCount()).toBe(0)
})

test('a partial download still expires after 20 idle seconds and late bytes cannot extend a retry', async () => {
    for (const cancel of [false, true]) {
        const { stop, replay, open } = pending()
        const late = replay.transferred
        vi.advanceTimersByTime(15_000)
        replay.transferred?.()
        vi.advanceTimersByTime(19_999)
        expect(stop.signal.aborted).toBe(false)
        if (cancel) stop.abort()
        else vi.advanceTimersByTime(1)
        await expect(open).rejects.toMatchObject({ name: cancel ? 'AbortError' : 'TimeoutError' })
        expect(replay).toEqual({})
        const retry = pending()
        vi.advanceTimersByTime(15_000)
        late?.()
        vi.advanceTimersByTime(5_000)
        await expect(retry.open).rejects.toMatchObject({ name: 'TimeoutError' })
        expect(vi.getTimerCount()).toBe(0)
    }
})

test('a continuous download cannot postpone the absolute notebook deadline', async () => {
    const { stop, replay, open } = pending()
    for (let i = 0; i < 7; i++) {
        vi.advanceTimersByTime(15_000)
        replay.transferred?.()
    }
    vi.advanceTimersByTime(14_999)
    expect(stop.signal.aborted).toBe(false)
    vi.advanceTimersByTime(1)
    await expect(open).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(replay).toEqual({})
    expect(vi.getTimerCount()).toBe(0)
})

test('progress cannot extend a notebook attempt past two minutes', async () => {
    const { stop, verified, open } = pending()
    for (let n = 1; n < 12; n++) {
        vi.advanceTimersByTime(10_000)
        verified(n)
    }
    expect(stop.signal.aborted).toBe(false)
    vi.advanceTimersByTime(10_000)
    await expect(open).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(vi.getTimerCount()).toBe(0)
})

test('no progress times out and cancelled work stays cancelled', async () => {
    const stalled = pending()
    vi.advanceTimersByTime(20_000)
    await expect(stalled.open).rejects.toMatchObject({ name: 'TimeoutError' })
    const next = pending()
    next.stop.abort('cancelled')
    next.progress()
    await expect(next.open).rejects.toBe('cancelled')
    next.verified(1)
    expect(vi.getTimerCount()).toBe(0)
})

test('active account conversion is not subject to the notebook ceiling', async () => {
    const stop = new AbortController()
    let observer!: ReplayProgress
    await openLibraryWithDeadline(stop, stop.signal, async (progress, replay) => {
        observer = replay
        for (let n = 0; n < 15; n++) {
            vi.advanceTimersByTime(19_000)
            if (n < 5) replay.transferred?.()
            else if (n < 10) replay.verified?.('directory', n)
            else replay.object?.('object-' + n)
        }
        vi.advanceTimersByTime(19_000)
        progress()
    })
    expect(stop.signal.aborted).toBe(false)
    expect(observer).toEqual({})
    expect(vi.getTimerCount()).toBe(0)
})

test('repeated evidence cannot keep an idle library import alive, and cancellation detaches the observer', async () => {
    for (const cancel of [false, true]) {
        const stop = new AbortController()
        let observer!: ReplayProgress
        const open = openLibraryWithDeadline(stop, stop.signal, (_, replay) => {
            observer = replay
            return new Promise<void>(() => {})
        })
        vi.advanceTimersByTime(19_000)
        observer.transferred?.()
        vi.advanceTimersByTime(19_000)
        observer.verified?.('book', 2)
        observer.object?.('chunk')
        vi.advanceTimersByTime(19_999)
        observer.verified?.('book', 2)
        observer.object?.('chunk')
        expect(stop.signal.aborted).toBe(false)
        if (cancel) stop.abort()
        else vi.advanceTimersByTime(1)
        await expect(open).rejects.toMatchObject({ name: cancel ? 'AbortError' : 'TimeoutError' })
        expect(observer).toEqual({})
        expect(vi.getTimerCount()).toBe(0)
    }
})

test('synchronous work that overruns a deadline cannot win a race with a delayed timer', async () => {
    let clock = 0
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock)
    try {
        for (const n of [0, 11]) {
            const stop = new AbortController()
            const open = openNotebookWithDeadline(stop, stop.signal, async progress => {
                for (let i = 0; i < n; i++) {
                    clock += 10_000
                    progress()
                }
                clock += n ? 10_001 : 20_001
                if (!n) progress()
                return 'opened'
            })
            await expect(open).rejects.toMatchObject({ name: 'TimeoutError' })
            expect(vi.getTimerCount()).toBe(0)
        }
    } finally { now.mockRestore() }
})

test('separate verified PDF chunks extend an open once each, even before the first save', async () => {
    const { stop, replay, open } = pending()
    for (const id of ['first', 'second']) {
        vi.advanceTimersByTime(19_000)
        replay.object?.(id)
    }
    vi.advanceTimersByTime(19_999)
    replay.object?.('first')
    expect(stop.signal.aborted).toBe(false)
    vi.advanceTimersByTime(1)
    await expect(open).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(replay.object).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
})

test('a synchronous conversion or signed replay can outlast the library idle window', async () => {
    let clock = 0
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock)
    try {
        const stop = new AbortController()
        const access = new AbortController()
        const signal = AbortSignal.any([access.signal, stop.signal])
        let observer!: ReplayProgress
        const opened = await openLibraryWithDeadline(stop, signal, async (_, replay) => {
            observer = replay
            clock += 19_000
            const count = replay.synchronous!(() => { clock += 90_000; return 403 })
            replay.transferred?.()
            clock += 19_000
            replay.synchronous!(() => { clock += 35_000 })
            replay.verified?.('book', count)
            clock += 19_999
            return count
        })
        expect(opened).toBe(403)
        expect(signal.aborted).toBe(false)
        expect(observer).toEqual({})
        expect(vi.getTimerCount()).toBe(0)
    } finally { now.mockRestore() }
})

test('synchronous replay cannot revive an idle library or award time to repeated evidence', async () => {
    let clock = 0
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock)
    try {
        for (const overdue of [false, true]) {
            const stop = new AbortController()
            let ran = false
            const open = openLibraryWithDeadline(stop, stop.signal, async (_, replay) => {
                replay.verified?.('book', 1)
                clock += overdue ? 20_000 : 19_000
                replay.synchronous!(() => { ran = true; clock += 60_000 })
                replay.verified?.('book', 1)
                clock += 1_000
                replay.transferred?.()
            })
            await expect(open).rejects.toMatchObject({ name: 'TimeoutError' })
            expect(ran).toBe(!overdue)
            expect(vi.getTimerCount()).toBe(0)
        }
    } finally { now.mockRestore() }
})

test('waiting after replay still times out, cancellation wins and a fresh attempt can succeed', async () => {
    for (const cancel of [false, true]) {
        const stop = new AbortController()
        const access = new AbortController()
        const signal = AbortSignal.any([access.signal, stop.signal])
        let observer!: ReplayProgress
        const open = openLibraryWithDeadline(stop, signal, (_, replay) => {
            observer = replay
            return replay.synchronous!(() => new Promise<void>(() => {}))
        })
        if (cancel) access.abort()
        else vi.advanceTimersByTime(20_000)
        await expect(open).rejects.toMatchObject({ name: cancel ? 'AbortError' : 'TimeoutError' })
        expect(observer).toEqual({})
        expect(vi.getTimerCount()).toBe(0)
    }
    const retry = new AbortController()
    await expect(openLibraryWithDeadline(retry, retry.signal, async (_, replay) => replay.synchronous!(() => 49)))
        .resolves.toBe(49)
    const book = new AbortController()
    await openNotebookWithDeadline(book, book.signal, async (_, replay) => {
        expect(replay.synchronous).toBeUndefined()
    })
})
