import { expect, test } from 'bun:test'
import { connectTablet } from '../src/connect-tablet'
import { sendProfile, tabletLink } from '../../web/src/lib/tablet-connect'

test('only the matching origin and setup link can complete a transfer', async () => {
    const origin = 'https://weft.page'
    let announce!: (url: string) => void
    const link = new Promise<string>(resolve => { announce = resolve })
    const received = connectTablet(origin, false, data => data, announce)
    const url = new URL(await link)
    expect(url.origin).toBe(origin)
    const setup = tabletLink(url.hash)!
    const original = globalThis.fetch
    let sender = 'https://another.example'
    const profile = JSON.stringify({ directory: 'sample profile' })
    try {
        globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], options?: RequestInit) => {
            const payload = options!.body as Blob
            expect(await payload.text()).not.toContain('sample profile')
            return original(input, { ...options, headers: { origin: sender } })
        }, original)
        await expect(sendProfile(setup, profile)).rejects.toThrow()
        sender = origin
        await expect(sendProfile({ ...setup, key: '0'.repeat(64) }, profile)).rejects.toThrow()
        await sendProfile(setup, profile)
        expect(await received).toBe(profile)
    } finally { globalThis.fetch = original }
})
