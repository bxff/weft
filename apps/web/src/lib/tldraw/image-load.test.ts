import { expect, test } from 'bun:test'
import { ImageLoads, imageDataUrl } from './image-load'

function page() {
    const images = new ImageLoads<string>()
    const state = { displayed: undefined as string | undefined, reads: 0, fingerprints: 0, errors: 0 }
    function load(hash: string | undefined, read: (signal: AbortSignal) => Promise<string>, refresh = true) {
        return images.load('id', 'photo.png', refresh, {
            displayed: state.displayed,
            fingerprint: () => { state.fingerprints++; return hash },
            read: signal => { state.reads++; return read(signal) },
            display: url => { state.displayed = url },
            failed: () => { state.errors++ },
        })
    }
    return { state, images, load }
}

test('journal refresh reuses ongoing and installed photos and layout skips hashing', async () => {
    const { state, load } = page()
    const first = Promise.withResolvers<string>()
    const pending = load('A', () => first.promise, false)
    await load('A', async () => 'unexpected', false)
    await load('A', async () => 'unexpected')
    first.resolve('pixels')
    await pending
    await load('A', async () => 'unexpected', false)
    await load('A', async () => 'unexpected')
    expect(state).toEqual({ displayed: 'pixels', reads: 1, fingerprints: 3, errors: 0 })
    state.displayed = undefined
    await load('A', async () => 'recreated asset')
    expect(state).toMatchObject({ displayed: 'recreated asset', reads: 2 })
})

test('an online refresh during a local miss retries once without further polling', async () => {
    const { state, load } = page()
    const local = Promise.withResolvers<string>()
    const pending = load('same', async () => state.reads === 1 ? local.promise : 'online', false)
    await load('same', async () => 'unexpected')
    await load('same', async () => 'unexpected')
    local.reject(Error('local miss'))
    await pending
    expect(state).toMatchObject({ displayed: 'online', reads: 2, errors: 0 })
})

test('the first online handoff retries eligible reads without reloading good photos or looping', async () => {
    for (const scenario of ['ready', 'failed', 'busy']) {
        const { state, load, images } = page()
        const first = Promise.withResolvers<string>()
        const pending = load('A', async () => state.reads === 1 ? first.promise : 'online')
        if (scenario === 'ready') first.resolve('local')
        if (scenario === 'failed') first.reject(Error())
        if (scenario !== 'busy') await pending
        const retries: Promise<void>[] = []
        const retry = () => retries.push(load('A', async () => { throw Error() }))
        images.online(retry)
        if (scenario === 'busy') first.reject(Error())
        await Promise.all([pending, ...retries])
        images.online(retry)
        expect(retries).toHaveLength(scenario === 'failed' ? 1 : 0)
        expect(state.reads).toBe(scenario === 'ready' ? 1 : 2)
        expect(state.displayed).toBe(scenario === 'ready' ? 'local' : scenario === 'busy' ? 'online' : undefined)
    }
})

test('failed or missing replacements clear obsolete bytes and remain retryable', async () => {
    const { state, load } = page()
    await load('A', async () => 'A')
    const failed = Promise.withResolvers<string>()
    const replacement = load('B', () => failed.promise)
    expect(state.displayed).toBeUndefined()
    failed.reject(Error())
    await replacement
    expect(state).toMatchObject({ displayed: undefined, reads: 2, errors: 1 })
    await load('B', async () => 'B', false)
    expect(state.displayed).toBe('B')
    await load(undefined, async () => { throw Error() })
    expect(state).toMatchObject({ displayed: undefined, reads: 4, errors: 2 })
    await load(undefined, async () => 'unverified')
    await load(undefined, async () => 'new')
    expect(state.displayed).toBe('new')
})

test('a late A or B completion cannot replace restored A or a different page', async () => {
    const { state, images, load } = page()
    const a = Promise.withResolvers<string>(), b = Promise.withResolvers<string>()
    const signals: AbortSignal[] = []
    const old = load('A', signal => { signals.push(signal); return a.promise })
    const newer = load('B', signal => { signals.push(signal); return b.promise })
    const other = page()
    await other.load('A', async () => 'other page')
    await load('A', async () => 'restored')
    expect(signals.map(s => s.aborted)).toEqual([true, true])
    b.resolve('B')
    a.reject(Error())
    await Promise.all([old, newer])
    expect(state).toMatchObject({ displayed: 'restored', errors: 0 })
    const closing = load('C', async signal => { signals.push(signal); return 'C' })
    images.clear()
    await closing
    expect(signals[2]?.aborted).toBe(true)
    expect(state.displayed).toBeUndefined()
    expect(other.state.displayed).toBe('other page')
})

test('a cancelled local read cannot enter Blob or FileReader conversion', async () => {
    let resolve!: (bytes: Uint8Array) => void
    const stop = new AbortController()
    const read = () => new Promise<Uint8Array>(finish => { resolve = finish })
    const request = imageDataUrl(read, 'photo.png', stop.signal)
    stop.abort()
    resolve(Uint8Array.of(1, 2, 3))
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
})
