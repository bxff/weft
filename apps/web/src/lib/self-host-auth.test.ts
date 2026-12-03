import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { getAuthToken, selfHostLogin, signOut } from './auth'
import { fetchBlobUrl } from './authedAsset'
import { libraryCacheScope } from './library-cache'
import { rememberedPdfRevision, rememberPdfRevision } from './pdfByteCache'
import { connection, setCloudUrl } from './settings'
import { openSource } from './sourceFile'
import { resetTransport, transport } from './transport'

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
    resetTransport()
    restoreGlobals()
})

test('a site without a configured relay uses its own origin', () => {
    setCloudUrl('')
    expect(connection().cloudUrl).toBe('https://app.example.invalid')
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

test('a mounted transport stops when the selected relay changes', async () => {
    const requests: Array<{ url: string; authorization: string | null }> = []
    const mock = mockFetch(async (input, init) => {
        const url = String(input)
        requests.push({ url, authorization: new Headers(init?.headers).get('authorization') })
        if (url.endsWith('/api/login')) {
            return Response.json({ token: url.startsWith(firstRelay) ? 'test-first' : 'test-second' })
        }
        return Response.json([])
    })
    try {
        await selfHostLogin('test-password')
        const mounted = transport()
        await mounted.listDocuments()
        setCloudUrl(secondRelay)
        await selfHostLogin('test-password')
        await expect(mounted.listDocuments()).rejects.toThrow()
        await transport().listDocuments()
        expect(requests.filter(({ url }) => url.endsWith('/api/documents'))).toEqual([
            { url: firstRelay + '/api/documents', authorization: 'Bearer test-first' },
            { url: secondRelay + '/api/documents', authorization: 'Bearer test-second' },
        ])
    } finally {
        mock.mockRestore()
    }
})

test('a PDF opened for one relay cannot use credentials for another', async () => {
    const requested: string[] = []
    const mock = mockFetch(async (input) => {
        const url = String(input)
        requested.push(url)
        if (url.endsWith('/api/login')) return Response.json({ token: 'test-token' })
        return new Response(new Uint8Array(1), {
            status: 206, headers: { 'content-range': 'bytes 0-0/30000000' },
        })
    })
    try {
        await selfHostLogin('test-password')
        const handle = await openSource('test-doc')
        expect(handle.kind).toBe('range')
        if (handle.kind !== 'range') throw new Error('Expected a byte range handle')
        expect(await handle.getHeaders()).toEqual({ authorization: 'Bearer test-token' })
        setCloudUrl(secondRelay)
        await selfHostLogin('test-password')
        await expect(handle.getHeaders()).rejects.toThrow('relay changed')
        expect(requested).toEqual([
            firstRelay + '/api/login',
            firstRelay + '/api/documents/test-doc/file',
            secondRelay + '/api/login',
        ])
    } finally {
        mock.mockRestore()
    }
})

test('a cancelled PDF probe cannot stop a newer revision from filling its offline cache', async () => {
    localStorage.setItem('weft-dev-user', 'range-fixture')
    const size = 1_350_000
    const oldRequest = Promise.withResolvers<void>()
    const oldReply = Promise.withResolvers<Response>()
    const fullRequest = Promise.withResolvers<AbortSignal>()
    const fullReply = Promise.withResolvers<Response>()
    const stored = Promise.withResolvers<Response>()
    Object.defineProperty(globalThis, 'caches', { configurable: true, value: {
        async open() {
            return {
                async match() { return undefined },
                async put(_key: string, file: Response) { stored.resolve(file) },
            }
        },
    } })
    const oldEtag = `"${'a'.repeat(64)}"`
    const newEtag = `"${'b'.repeat(64)}"`
    const prefix = (etag: string) => new Response(new Uint8Array(65536), {
        status: 206, headers: { etag, 'content-range': `bytes 0-65535/${size}` },
    })
    let probes = 0
    const mock = mockFetch(async (_input, init) => {
        if (new Headers(init?.headers).has('range')) {
            if (++probes === 1) {
                oldRequest.resolve()
                return oldReply.promise
            }
            return prefix(newEtag)
        }
        fullRequest.resolve(init!.signal!)
        return fullReply.promise
    })
    try {
        const lifetime = new AbortController()
        const older = openSource('replaced-pdf', undefined, { preferRanges: true, signal: lifetime.signal })
        await oldRequest.promise
        const newer = await openSource('replaced-pdf', undefined, { preferRanges: true })
        if (newer.kind !== 'partial') throw new Error('Expected a partial source')
        newer.fillOfflineCache()
        const fill = await fullRequest.promise
        lifetime.abort()
        oldReply.resolve(prefix(oldEtag))
        expect((await older).kind).toBe('error')
        expect(fill.aborted).toBe(false)
        fullReply.resolve(new Response(new Uint8Array(size), { headers: { etag: newEtag } }))
        expect((await stored.promise).headers.get('etag')).toBe(newEtag)
    } finally {
        mock.mockRestore()
    }
})

test('an offline PDF probe cannot reopen a revision invalidated while the request was pending', async () => {
    localStorage.setItem('weft-dev-user', 'range-fixture')
    const url = new URL('/api/documents/range-fixture/file', firstRelay)
    url.searchParams.set('weft-cache-owner', libraryCacheScope()!)
    const etag = `"${'a'.repeat(64)}"`
    const size = 24 * 1024 * 1024
    const key = url.href
    const saved = { key, size, etag, checkedAt: 2 }
    rememberPdfRevision(saved, undefined)
    url.searchParams.set('weft-pdf-revision', etag)
    url.searchParams.set('weft-pdf-offset', '0')
    const block = url.href
    localStorage.setItem('weft-pdf-byte-index', JSON.stringify({
        [block]: { file: key, bytes: 1024 * 1024, at: 1 },
    }))
    Object.defineProperty(globalThis, 'caches', { configurable: true, value: {
        async open(name: string) {
            return {
                async match(request: string) {
                    if (name === 'weft-pdf-bytes' && request === block) {
                        return new Response(new Uint8Array(1024 * 1024))
                    }
                },
            }
        },
    } })
    const started = Promise.withResolvers<void>()
    const network = Promise.withResolvers<Response>()
    const mock = mockFetch(() => {
        started.resolve()
        return network.promise
    })
    try {
        const opening = openSource('range-fixture', undefined, { preferRanges: true })
        await started.promise
        // An authoritative removal remains current even if the wall clock stepped back.
        rememberPdfRevision({ key, size: 0, etag: '', checkedAt: 1 }, saved)
        network.reject(new Error('offline'))
        expect((await opening).kind).toBe('error')
        rememberPdfRevision(saved, saved)
        expect(rememberedPdfRevision(key)?.size).toBe(0)
    } finally {
        mock.mockRestore()
    }
})

test.each(['partial response', 'short same revision', 'different revision'] as const)(
    'a whole PDF retry validates the response carrying the bytes (%s)', async mode => {
        localStorage.setItem('weft-dev-user', 'range-fixture')
        const older = `"${'a'.repeat(64)}"`
        const newer = `"${'b'.repeat(64)}"`
        const updates: string[] = []
        Object.defineProperty(globalThis, 'caches', { configurable: true, value: {
            async open() {
                return {
                    async match() { return undefined },
                    async put(_key: string, file: Response) { updates.push(file.headers.get('etag')!) },
                }
            },
        } })
        const mock = mockFetch(async (_input, init) => {
            if (new Headers(init?.headers).has('range')) {
                return new Response(new Uint8Array(65536), {
                    status: 206, headers: { etag: older, 'content-range': 'bytes 0-65535/1350000' },
                })
            }
            return new Response(new Uint8Array(70), {
                status: mode === 'partial response' ? 206 : 200,
                headers: { etag: mode === 'different revision' ? newer : older },
            })
        })
        try {
            const result = await openSource('whole-pdf-retry')
            if (mode === 'different revision') {
                expect(result.kind).toBe('data')
                expect(updates).toEqual([newer])
            } else {
                expect(result.kind).toBe('error')
                expect(updates).toEqual([])
            }
        } finally {
            mock.mockRestore()
        }
    },
)

test('a cold hosted PDF open takes its owner from the authenticated session', async () => {
    localStorage.setItem('weft-clerk-pk', 'pk_test_mock')
    const claims = { sub: 'pdf-reader', iss: 'https://fixture-issuer.test', exp: Date.now() / 1000 + 600 }
    const token = `fixture.${btoa(JSON.stringify(claims))}.signature`
    let user: { id: string } | null = null
    const host = Object.assign(window, {
        __WEFT_CLERK_MOCK__: {
            get user() { return user },
            session: {
                async getToken() {
                    user = { id: 'pdf-reader' }
                    return token
                },
            },
            async signOut() { user = null },
        },
    })
    const mock = mockFetch(async (_input, init) => {
        expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${token}`)
        return new Response(new Uint8Array([42]), { headers: { etag: 'pdf-revision' } })
    })
    try {
        const handle = await openSource('test-doc')
        expect(handle.kind).toBe('data')
        if (handle.kind !== 'data') throw new Error('Expected a source file')
        expect(handle.scope).toContain('pdf-reader')
        expect(handle.isCurrent()).toBe(true)
        expect(new Uint8Array(handle.data)).toEqual(new Uint8Array([42]))
        user = { id: 'different-reader' }
        expect(handle.isCurrent()).toBe(false)
    } finally {
        await signOut()
        Reflect.deleteProperty(host, '__WEFT_CLERK_MOCK__')
        mock.mockRestore()
    }
})

test.each(['issuer', 'provider'] as const)('browser assets follow the selected Clerk %s', async boundary => {
    const subject = 'fixture-asset-owner'
    let bearer = ''
    const host = Object.assign(window, {
        __WEFT_CLERK_MOCK__: {
            user: { id: subject },
            session: { async getToken() { return bearer } },
            async signOut() {},
        },
    })
    const select = (provider: string, issuer: string) => {
        localStorage.setItem('weft-clerk-pk', provider)
        localStorage.setItem(`weft-clerk-active/${encodeURIComponent(firstRelay)}/${encodeURIComponent(provider)}`,
            JSON.stringify(['clerk', issuer, subject]))
        bearer = `fixture.${btoa(JSON.stringify({ sub: subject, iss: issuer, exp: Date.now() / 1000 + 600 }))}.signature`
    }
    const requests: string[] = []
    const mock = mockFetch(async (_input, init) => {
        const auth = new Headers(init?.headers).get('authorization')
        expect(auth).toBe(`Bearer ${bearer}`)
        requests.push(auth!)
        return new Response(new Uint8Array([requests.length]))
    })
    try {
        const issuer = 'https://first-issuer.fixture.invalid'
        const provider = `fixture-${boundary}`
        select(provider, issuer)
        const originalScope = libraryCacheScope()
        expect(originalScope).toBeTruthy()
        const path = `/api/documents/asset-${boundary}/cover`
        const originalUrl = await fetchBlobUrl(path)
        expect(originalUrl).toBeTruthy()
        select(boundary === 'provider' ? provider + '-next' : provider,
            boundary === 'issuer' ? 'https://second-issuer.fixture.invalid' : issuer)
        expect(libraryCacheScope()).not.toBe(originalScope)
        const nextUrl = await fetchBlobUrl(path)
        expect(nextUrl).toBeTruthy()
        expect(nextUrl).not.toBe(originalUrl)
        expect(requests).toHaveLength(2)
    } finally {
        await signOut()
        Reflect.deleteProperty(host, '__WEFT_CLERK_MOCK__')
        mock.mockRestore()
    }
})
