// A preview can point at an explicitly staged local build. Never turn
// the browser's current host or query string into a shell command.
export function macOrigin(preview = '') {
    if (!preview) return 'https://weft.page'
    if (/^http:\/\/(?:localhost|127\.0\.0\.1):[1-9]\d{0,4}$/.test(preview) && Number(preview.split(':')[2]) <= 65535)
        return preview
    throw Error('Expected a loopback URL for the Mac preview.')
}
