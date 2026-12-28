import { expect, spyOn, test } from 'bun:test'
import { resolveObjectURL } from 'node:buffer'
import { ImageLoads, PENDING_PHOTO, imageObjectUrl, nativeSource, preparePhoto } from './image-load'

function page() {
    const images = new ImageLoads<string>()
    const state = { displayed: undefined as string | undefined, reads: 0, fingerprints: 0, errors: 0 }
    let src: string | undefined
    function load(hash: string | undefined, read: (signal: AbortSignal) => Promise<string>, refresh = true) {
        return images.load('id', 'photo.png', refresh, {
            displayed: state.displayed && src,
            fingerprint: () => { state.fingerprints++; return hash },
            read: signal => { state.reads++; return read(signal) },
            display: token => {
                src = token
                state.displayed = token ? images.resolve('id', 'photo.png', token) ?? undefined : undefined
                return true
            },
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

test('a cancelled local read cannot allocate a display URL', async () => {
    let resolve!: (bytes: Uint8Array) => void
    const stop = new AbortController()
    const read = () => new Promise<Uint8Array>(finish => { resolve = finish })
    const request = imageObjectUrl(read, 'photo.png', stop.signal, false)
    stop.abort()
    resolve(Uint8Array.of(1, 2, 3))
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
})

test('only the current controller, ID, filename and token can resolve a live photo', async () => {
    const images = new ImageLoads<string>()
    let displayed: string | undefined
    const filename = 'test.JPEG'
    const releases = spyOn(URL, 'revokeObjectURL')
    let errors = 0
    const load = (stamp: string, install = true, refresh = false) => images.load('a', filename, refresh, {
        displayed, fingerprint: () => stamp,
        read: signal => imageObjectUrl(async () => Uint8Array.of(9, 8, 7).subarray(1), filename, signal, false),
        display: token => {
            if (token && !install) return false
            displayed = token
            return true
        },
        failed: () => { errors++ },
    })
    try {
        await load('one')
        const first = displayed!
        const url = images.resolve('a', filename, first)!
        expect(nativeSource(first)).toBe(true)
        expect(first).not.toContain(url)
        expect(resolveObjectURL(url)?.type).toBe('image/jpeg')
        expect(new Uint8Array(await resolveObjectURL(url)!.arrayBuffer())).toEqual(Uint8Array.of(8, 7))
        expect(images.resolve('b', filename, first)).toBeNull()
        expect(images.resolve('a', 'different.png', first)).toBeNull()
        expect(images.resolve('a', filename, PENDING_PHOTO)).toBeNull()
        expect(new ImageLoads<string>().resolve('a', filename, first)).toBeNull()
        await load('one', true, true)
        expect(displayed).toBe(first)
        expect(releases).not.toHaveBeenCalled()

        await load('two', true, true)
        expect(images.resolve('a', filename, first)).toBeNull()
        expect(resolveObjectURL(url)).toBeUndefined()
        const second = images.resolve('a', filename, displayed!)!
        expect(second).not.toBe(url)
        images.forget('a')
        images.forget('a')
        expect(resolveObjectURL(second)).toBeUndefined()
        expect(releases).toHaveBeenCalledTimes(2)

        // Undo restores the old record, not a live resource.
        displayed = first
        await load('two')
        expect(displayed).not.toBe(first)
        expect(images.resolve('a', filename, displayed!)).toStartWith('blob:')
        await load('three', false, true)
        expect(displayed).toBeUndefined()
        expect([...images.entries()]).toHaveLength(0)
        expect(releases).toHaveBeenCalledTimes(4)
        await load('four')
        images.clear()
        images.clear()
        expect(releases).toHaveBeenCalledTimes(5)
        expect(errors).toBe(0)
    } finally {
        images.clear()
        releases.mockRestore()
    }
})

test('paste reads bytes while validating dimensions and only reuses the exact committed file', async () => {
    const prior = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap')
    const closes: string[] = []
    const file = new File(['abc'], 'sample.png', { type: 'image/png' })
    const bitmap = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const read = spyOn(file, 'arrayBuffer')
    Object.defineProperty(globalThis, 'createImageBitmap', { configurable: true, value: async (f: File) => {
        started.resolve()
        await bitmap.promise
        return { width: 20, height: 40, close: () => closes.push(f.name) }
    } })
    try {
        const waiting = preparePhoto(file, 'id.png')
        await started.promise
        expect(read).toHaveBeenCalledTimes(1)
        bitmap.resolve()
        const { photo, width, height } = await waiting
        expect([width, height]).toEqual([20, 40])
        expect(closes).toEqual(['sample.png'])
        const hash = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
        expect(photo.fingerprint).toBe(hash)
        let reads = 0
        for (const [name, digest, match] of [
            ['id.png', hash, true], ['other.png', hash, false],
            ['id.png', '0'.repeat(64), false], ['id.png', undefined, false],
        ] as const) {
            const stop = new AbortController()
            const resource = await imageObjectUrl(async () => {
                reads++
                return new TextEncoder().encode('new')
            }, name, stop.signal, false, digest, photo)
            try { expect(await resolveObjectURL(resource)?.text()).toBe(match ? 'abc' : 'new') }
            finally { stop.abort() }
        }
        expect(reads).toBe(3)
        read.mockRejectedValueOnce(Error('file gone'))
        await expect(preparePhoto(file, 'again.png')).rejects.toThrow('file gone')
        expect(closes).toHaveLength(2)
    } finally {
        bitmap.resolve()
        read.mockRestore()
        if (prior) Object.defineProperty(globalThis, 'createImageBitmap', prior)
        else Reflect.deleteProperty(globalThis, 'createImageBitmap')
    }
})

test('failed and superseded full previews release their URLs once, including during decode', async () => {
    const prior = Object.getOwnPropertyDescriptor(globalThis, 'Image')
    const releases = spyOn(URL, 'revokeObjectURL')
    try {
        for (const stage of ['failure', 'aborted', 'ready']) {
            const started = Promise.withResolvers<string>()
            const decoded = Promise.withResolvers<void>()
            const stop = new AbortController()
            Object.defineProperty(globalThis, 'Image', { configurable: true, value: class {
                src = ''
                decode() { started.resolve(this.src); return decoded.promise }
                removeAttribute(name: string) { if (name === 'src') decoded.reject(stop.signal.reason) }
            } })
            const pending = imageObjectUrl(async () => Uint8Array.of(1), 'page.png', stop.signal, true)
            const url = await started.promise
            expect(resolveObjectURL(url)).toBeDefined()
            if (stage === 'failure') {
                decoded.reject(Error('corrupt'))
                await expect(pending).rejects.toThrow('corrupt')
                expect(resolveObjectURL(url)).toBeUndefined()
            } else if (stage === 'aborted') {
                stop.abort()
                await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
            } else {
                decoded.resolve()
                expect(await pending).toBe(url)
                expect(resolveObjectURL(url)).toBeDefined()
            }
            stop.abort()
            expect(resolveObjectURL(url)).toBeUndefined()
        }
        expect(releases).toHaveBeenCalledTimes(3)
    } finally {
        releases.mockRestore()
        if (prior) Object.defineProperty(globalThis, 'Image', prior)
        else Reflect.deleteProperty(globalThis, 'Image')
    }
})

test('clipboard drafts expire on mismatch, failed reload, deletion and teardown', async () => {
    for (const digest of ['match', 'other', undefined]) {
        const loads = new ImageLoads<string>(), token = 'asset:weft/draft'
        const file = new Blob(['original'], { type: 'image/png' })
        loads.stage('id', 'photo.png', token, file, 'match')
        const first = loads.resolve('id', 'photo.png', token)!
        let reads = 0, errors = 0
        expect(await resolveObjectURL(first)?.text()).toBe('original')
        expect(loads.resolve('other', 'photo.png', token)).toBeNull()
        expect(loads.resolve('id', 'replacement.png', token)).toBeNull()
        await loads.load('id', 'photo.png', true, {
            displayed: token,
            fingerprint: () => digest,
            read: async () => { reads++; throw Error('offline') },
            display: value => { expect(value).toBeUndefined(); return true },
            failed: () => { errors++ },
        })
        expect([reads, errors]).toEqual(digest === 'match' ? [0, 0] : [1, 1])
        expect(!!resolveObjectURL(first)).toBe(digest === 'match')
        loads.forget('id')
        expect(resolveObjectURL(first)).toBeUndefined()
        loads.stage('id', 'photo.png', token, file, 'match')
        const restored = loads.resolve('id', 'photo.png', token)!
        expect(restored).not.toBe(first)
        loads.clear()
        expect(resolveObjectURL(restored)).toBeUndefined()
    }
})
