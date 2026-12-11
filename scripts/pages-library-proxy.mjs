const listPath = '/api/documents'
const pagePath = /^\/api\/page-read\/([\w-]{1,128})\/([\w-]{1,128})\/(snapshot|ops)$/
const privateHeaders = {
    'cache-control': 'private, no-store',
    'content-type': 'application/json',
    'x-content-type-options': 'nosniff',
    vary: 'Authorization, Accept-Encoding',
}

const pageResponseHeaders = [
    'content-type', 'content-encoding',
    'x-snapshot-seq', 'x-snapshot-op-seq', 'x-snapshot-revert', 'x-snapshot-complete',
    'x-weft-snapshot-authority', 'x-weft-guarded-save', 'x-weft-native-text-convergence',
    'x-weft-snapshot-recovery', 'x-weft-recoverable-snapshot',
]

export function libraryProxy(origin, requestUpstream = fetch, pageReads = false) {
    const target = new URL(listPath, origin)
    const error = (status, message) => Response.json({ error: message }, { status, headers: privateHeaders })
    return {
        async fetch(request, env) {
            const url = new URL(request.url)
            const page = pageReads ? pagePath.exec(url.pathname) : null
            if (url.pathname !== listPath && !page) return env.ASSETS.fetch(request)
            if (request.method !== 'GET') return error(405, 'Method not allowed')
            if (request.headers.get('sec-fetch-site') === 'cross-site' ||
                (request.headers.get('origin') && request.headers.get('origin') !== url.origin)) {
                return error(403, 'Same-origin requests only')
            }
            const authorization = request.headers.get('authorization')
            if (!authorization?.startsWith('Bearer ')) return error(401, 'Sign in required')
            if (page) {
                const [, doc, sheet, kind] = page
                const endpoint = new URL(`/api/documents/${doc}/pages/${sheet}/${kind}`, origin)
                const seq = request.headers.get('x-if-snapshot-seq-gt')
                const headers = {
                    authorization, 'cache-control': 'no-store',
                    'accept-encoding': request.headers.get('accept-encoding') ?? 'identity',
                }
                if (kind === 'ops') {
                    const since = url.searchParams.get('since')
                    if (since === null || !/^\d+$/.test(since) || !Number.isSafeInteger(Number(since)) ||
                        url.searchParams.size !== 1) return error(400, 'Invalid operation cursor')
                    endpoint.searchParams.set('since', since)
                } else {
                    if (url.search || (seq !== null && (!/^\d+$/.test(seq) || !Number.isSafeInteger(Number(seq))))) {
                        return error(400, 'Invalid snapshot cursor')
                    }
                    if (seq !== null) headers['x-if-snapshot-seq-gt'] = seq
                }
                let upstream
                try {
                    upstream = await requestUpstream(endpoint, { headers, redirect: 'manual', cache: 'no-store' })
                } catch {
                    return error(502, 'Relay unavailable')
                }
                const type = upstream.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
                const empty = kind === 'snapshot' && (upstream.status === 204 || upstream.status === 304 && seq !== null)
                if (!empty && !(upstream.status === 200 && type === (kind === 'snapshot' ? 'application/octet-stream' : 'application/json')) &&
                    !(upstream.status >= 400 && type === 'application/json')) {
                    void upstream.body?.cancel().catch(() => {})
                    return error(502, 'Unexpected relay response')
                }
                const reply = new Headers(privateHeaders)
                reply.delete('content-type')
                for (const name of pageResponseHeaders) {
                    const value = upstream.headers.get(name)
                    if (value !== null) reply.set(name, value)
                }
                // Leave compressed snapshot streams untouched through the edge.
                return new Response(upstream.body, { status: upstream.status, headers: reply })
            }
            const validator = request.headers.get('if-none-match')
            let upstream
            try {
                upstream = await requestUpstream(target, {
                    // Let the Worker handle browser-facing compression. The
                    // upstream body is passed through as decoded JSON.
                    headers: { authorization, accept: 'application/json', 'cache-control': 'no-store',
                        'accept-encoding': 'identity', ...(validator && { 'if-none-match': validator }) },
                    redirect: 'manual',
                    cache: 'no-store',
                })
            } catch {
                return error(502, 'Relay unavailable')
            }
            const etag = upstream.headers.get('etag')
            const headers = { ...privateHeaders, ...(etag && { etag }) }
            if (upstream.status === 304 && validator && etag === validator) {
                return new Response(null, { status: 304, headers })
            }
            if (!upstream.headers.get('content-type')?.toLowerCase().startsWith('application/json') ||
                (upstream.status >= 300 && upstream.status < 400)) {
                return error(502, 'Unexpected relay response')
            }
            return new Response(upstream.body, { status: upstream.status, headers })
        },
    }
}
