import { expect, test } from 'bun:test'
import { ImageLoads, imageDataUrl } from './image-load'

test('unrelated journal refresh preserves both in-flight and already installed pixels', () => {
    const images = new ImageLoads<string>()
    const first = images.start('id', 'photo.png', 'hash1', 'blank', 'blank', false)!
    expect(images.start('id', 'photo.png', 'hash1', 'blank', 'blank', true)).toBeUndefined()
    expect(first.stop.signal.aborted).toBe(false)
    images.installed('id', first, 'pixels1')
    images.finished('id', first)
    expect(images.start('id', 'photo.png', 'hash1', 'pixels1', 'blank', true)).toBeUndefined()
})

test('same filename replacement and unknown fingerprint still refresh, with stale completion fenced', () => {
    const images = new ImageLoads<string>()
    const first = images.start('id', 'photo.png', 'hash1', 'blank', 'blank', false)!
    const replacement = images.start('id', 'photo.png', 'hash2', 'blank', 'blank', true)!
    expect(first.stop.signal.aborted).toBe(true)
    images.installed('id', first, 'old')
    images.finished('id', first)
    expect(images.start('id', 'photo.png', 'hash2', 'blank', 'blank', true)).toBeUndefined()
    images.installed('id', replacement, 'new')
    expect(images.start('id', 'photo.png', undefined, 'new', 'blank', true)).toBeDefined()
    expect(replacement.stop.signal.aborted).toBe(true)
})

test('failed reads can retry and dispose cancels active requests', () => {
    const images = new ImageLoads<string>()
    const first = images.start('id', 'photo.png', 'hash1', 'blank', 'blank', false)!
    images.finished('id', first)
    const retry = images.start('id', 'photo.png', 'hash1', 'blank', 'blank', false)!
    expect(retry).toBeDefined()
    images.clear()
    expect(retry.stop.signal.aborted).toBe(true)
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
