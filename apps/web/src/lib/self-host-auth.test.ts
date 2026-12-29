import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { getAuthToken, selfHostLogin, signOut } from './auth'
import { apiBase, isSelfHosted, setCloudUrl, watchRelayChange } from './settings'

const firstRelay = 'https://first-relay.invalid'
const secondRelay = 'https://second-relay.invalid'
let restoreGlobals: () => void

function mockFetch(implementation: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>) {
    return spyOn(globalThis, 'fetch').mockImplementation(
        Object.assign(implementation, { preconnect: globalThis.fetch.preconnect }),
    )
}

beforeEach(() => {
    const values = new Map<string, string>([['weft-clerk-pk', '']])
    const props = {
        localStorage: {
            getItem: (key: string) => values.get(key) ?? null,
            setItem: (key: string, value: string) => values.set(key, value),
            removeItem: (key: string) => values.delete(key),
        },
        window: Object.assign(new EventTarget(), { location: { origin: 'https://app.example.invalid' } }),
        caches: undefined,
        WebSocket: class FakeSocket { close() {} },
    }
    const descriptors = Object.getOwnPropertyDescriptors(globalThis)
    for (const [key, value] of Object.entries(props)) {
        Object.defineProperty(globalThis, key, { configurable: true, value })
    }
    restoreGlobals = () => {
        for (const key of Object.keys(props)) {
            if (descriptors[key]) Object.defineProperty(globalThis, key, descriptors[key])
            else Reflect.deleteProperty(globalThis, key)
        }
    }
    setCloudUrl(firstRelay)
})

afterEach(() => {
    restoreGlobals()
})

test('a site without a configured relay uses its own origin', () => {
    setCloudUrl('')
    expect(apiBase()).toBe('https://app.example.invalid')
})

test('a stored override trims whitespace and only the final slash, even on the site origin', () => {
    localStorage.setItem('weft-server-url', '  https://app.example.invalid/gateway//  ')
    expect(apiBase()).toBe('https://app.example.invalid/gateway/')
    localStorage.setItem('weft-server-url', ' https://app.example.invalid/ ')
    expect(isSelfHosted()).toBe(true)
    expect(apiBase()).toBe('https://app.example.invalid')
    localStorage.setItem('weft-server-url', '  ')
    expect(isSelfHosted()).toBe(false)
    expect(apiBase()).toBe('https://app.example.invalid')
})

test('relay watchers follow effective local changes and cross-tab resets until aborted', () => {
    const controller = new AbortController()
    const changes: string[] = []
    watchRelayChange(() => changes.push(apiBase()), controller.signal)
    const storage = (key: string | null) => window.dispatchEvent(Object.assign(new Event('storage'), { key }))
    setCloudUrl(`  ${firstRelay}/ `)
    storage('unrelated')
    expect(changes).toEqual([])
    setCloudUrl(secondRelay)
    localStorage.setItem('weft-server-url', firstRelay)
    storage('weft-server-url')
    localStorage.removeItem('weft-server-url')
    storage(null)
    controller.abort()
    setCloudUrl(firstRelay)
    storage(null)
    expect(changes).toEqual([secondRelay, firstRelay, 'https://app.example.invalid'])
})

test('self-host credentials stay bound to the relay that issued them', async () => {
    const mock = mockFetch(async (input) => {
        const url = new URL(String(input))
        return Response.json({ token: url.origin === firstRelay ? 'test-first' : 'test-second' })
    })
    try {
        localStorage.setItem('weft-selfhost-jwt', 'unattributed-test-token')
        expect(await getAuthToken()).toBeNull()
        await selfHostLogin('test-password')
        expect(await getAuthToken()).toBe('test-first')
        setCloudUrl(secondRelay)
        expect(await getAuthToken()).toBeNull()
        await selfHostLogin('test-password')
        expect(await getAuthToken()).toBe('test-second')
        await signOut()
        expect(await getAuthToken()).toBeNull()
        setCloudUrl(firstRelay)
        expect(await getAuthToken()).toBe('test-first')
    } finally {
        mock.mockRestore()
    }
})

test('changing the relay and back invalidates an in-flight sign-in', async () => {
    const response = Promise.withResolvers<Response>()
    const mock = mockFetch(() => response.promise)
    try {
        const signingIn = selfHostLogin('test-password')
        setCloudUrl(secondRelay)
        setCloudUrl(firstRelay)
        response.resolve(Response.json({ token: 'test-first' }))
        await expect(signingIn).rejects.toThrow('relay changed')
        expect(await getAuthToken()).toBeNull()
    } finally {
        mock.mockRestore()
    }
})

test('another tab changing the selected relay invalidates an in-flight sign-in', async () => {
    const response = Promise.withResolvers<Response>()
    const mock = mockFetch(() => response.promise)
    try {
        const signingIn = selfHostLogin('test-password')
        localStorage.setItem('weft-server-url', secondRelay)
        window.dispatchEvent(Object.assign(new Event('storage'), { key: 'weft-server-url' }))
        localStorage.setItem('weft-server-url', firstRelay)
        window.dispatchEvent(Object.assign(new Event('storage'), { key: 'weft-server-url' }))
        response.resolve(Response.json({ token: 'test-first' }))
        await expect(signingIn).rejects.toThrow('relay changed')
        expect(await getAuthToken()).toBeNull()
    } finally {
        mock.mockRestore()
    }
})
