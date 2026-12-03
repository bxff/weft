const listPath = '/api/documents'
const privateHeaders = {
    'cache-control': 'private, no-store',
    'content-type': 'application/json',
    'x-content-type-options': 'nosniff',
    vary: 'Authorization, Accept-Encoding',
}

export function libraryProxy(origin, requestUpstream = fetch) {
    const target = new URL(listPath, origin)
    const error = (status, message) => Response.json({ error: message }, { status, headers: privateHeaders })
    return {
        async fetch(request, env) {
            const url = new URL(request.url)
            if (url.pathname !== listPath) return env.ASSETS.fetch(request)
            if (request.method !== 'GET') return error(405, 'Method not allowed')
            if (request.headers.get('sec-fetch-site') === 'cross-site' ||
                (request.headers.get('origin') && request.headers.get('origin') !== url.origin)) {
                return error(403, 'Same-origin requests only')
            }
            const authorization = request.headers.get('authorization')
            if (!authorization?.startsWith('Bearer ')) return error(401, 'Sign in required')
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
