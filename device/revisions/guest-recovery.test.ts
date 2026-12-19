import { beforeAll, expect, test } from 'bun:test'
import init, { guest_ink } from '../target/revisions/weft_revisions.js'
import { guestCopies, recoverOnDenial } from './guest-recovery'

// Reference bytes only. The wire vector supplies opaque IDs. No notebook
// is created or opened and the reader has no network or writer methods.
const vector = await Bun.file(new URL('../../apps/cloud/test/pack-v3.json', import.meta.url)).json() as {
    saves: { commitment: string }[]
}
const id = (n: number) => vector.saves[n]!.commitment
const page = await Bun.file(new URL('../../fixtures/ferrari-bridge-real-page.rm', import.meta.url)).bytes()
beforeAll(async () => {
    await init({ module_or_path: await Bun.file(new URL('../target/revisions/weft_revisions_bg.wasm', import.meta.url)).arrayBuffer() })
})

const edited = new Map([
    ['saved', { revision: id(0), number: 1 }],
    ['local', { revision: id(1), number: 2 }],
])

test('recover only the last local commit that is still pending in this edit tab', async () => {
    const reads: [string, string][] = []
    const main = {
        connection: { guest: 'edit' as const },
        log: { read(revision: string, key: string) { reads.push([revision, key]); return page } },
    }
    const pending = async () => [id(1), id(2)] // other tab also has work
    const copies = await guestCopies({ main, pending }, edited, new AbortController().signal)
    expect(reads).toEqual([[id(1), 'local/ink']])
    expect(copies.map(c => c.number)).toEqual([2])
    const bytes = new Uint8Array(await copies[0]!.file!.arrayBuffer())
    expect(Buffer.from(bytes).equals(guest_ink(page))).toBeTrue()
})

test('viewers, unopened tabs, confirmed pages and superseded sessions cannot recover copies', async () => {
    let reads = 0
    const main = {
        connection: { guest: 'edit' as const },
        log: { read() { reads++; return page } },
    }
    const signal = new AbortController().signal
    const pending = async () => [id(1)]
    const viewer = { ...main, connection: { guest: 'view' as const } }
    expect(await guestCopies({ main: viewer, pending }, edited, signal)).toEqual([])
    expect(await guestCopies({ main, pending }, new Map(), signal)).toEqual([])
    expect(await guestCopies({ main, pending: async () => [] }, edited, signal)).toEqual([])
    const closing = new AbortController()
    const stop = async () => { closing.abort(); return pending() }
    expect(await guestCopies({ main, pending: stop }, edited, closing.signal)).toEqual([])
    expect(reads).toBe(0)
})

test('an unavailable local page cannot trigger a fetch or block another download', async () => {
    const main = {
        connection: { guest: 'edit' as const },
        log: { read(revision: string) { return revision === id(1) ? page : undefined } },
    }
    const copies = await guestCopies({ main, pending: async () => [id(0), id(1)] }, edited, new AbortController().signal)
    expect(copies[0]).toEqual({ number: 1 })
    expect(copies[1]?.file?.size).toBeGreaterThan(0)
})

test('a rejected final save still offers the earlier pending page and permits retry', async () => {
    const reads: string[] = []
    const main = {
        connection: { guest: 'edit' as const },
        log: { read(_: string, key: string) { reads.push(key); return page } },
    }
    const book = { main, pending: async () => [id(0)] }
    const signal = new AbortController().signal
    const failed = await recoverOnDenial(book, edited, signal, async () => { throw Error('No space') })
    expect(failed?.saved).toBeFalse()
    expect(reads).toEqual(['saved/ink'])
    if (!failed || failed.copies === 'unavailable') throw Error('Missing earlier page')
    expect(failed.copies.map(copy => copy.number)).toEqual([1])
    expect(failed.copies[0]?.file?.size).toBeGreaterThan(0)
    const retried = await recoverOnDenial(book, edited, signal, async () => {})
    expect(retried?.saved).toBeTrue()
})

test('leaving during recovery cancels the pending read and clears the result', async () => {
    const closing = new AbortController()
    let reads = 0
    const main = {
        connection: { guest: 'edit' as const },
        log: { read() { reads++; return page } },
    }
    const pending = async () => { closing.abort(); return [id(0)] }
    const result = await recoverOnDenial({ main, pending }, edited, closing.signal, async () => { throw Error() })
    expect(result).toBeUndefined()
    expect(reads).toBe(0)
})
