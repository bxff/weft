// The same restrictions apply to the public page and the offline copy.
export const macEditorHeaders = {
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': [
        "frame-ancestors http://127.0.0.1:*",
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
        "worker-src 'self' blob:",
        "connect-src 'self' blob: data:",
        "img-src 'self' blob: data: https://cdn.tldraw.com",
        "font-src 'self' data:",
        "style-src 'self' 'unsafe-inline'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
    ].join('; '),
}
