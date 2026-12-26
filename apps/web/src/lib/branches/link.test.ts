import { expect, test } from 'bun:test'
import { parseInvitation, shareUrl } from './link'
import { verifyInvitation } from '../../../../../device/revisions/relay-access'

const invitation = { token: 'weft_share_' + 'a'.repeat(64), stream: 'c'.repeat(32), key: 'b'.repeat(64) }
const app = 'https://app.example.invalid'
const configured = 'https://relay.example.invalid'

test('public links contain two independent secrets only in the fragment', () => {
    const link = new URL(shareUrl(invitation, configured, app, configured))
    expect(parseInvitation(link.hash)).toEqual(invitation)
    for (const invalid of ['', link.hash + '.extra', '#v2' + link.hash.slice(3), link.hash.slice(0, -1),
        link.hash.replace(invitation.key, 'a'.repeat(64)), decodeURIComponent(link.hash).toUpperCase()]) {
        expect(parseInvitation(invalid)).toBeUndefined()
    }
    link.hash = ''
    expect(link.href).toBe(app + '/share')
    const hosted = 'https://my-weft.example.invalid'
    expect(new URL(shareUrl(invitation, hosted, app, configured)).origin).toBe(hosted)
    for (const input of ['http://relay.example.invalid', hosted + '/path', hosted + '?token', 'https://u:p@relay.example.invalid']) {
        expect(() => shareUrl(invitation, input, app, configured)).toThrow()
    }
})

test('authorization sends no content key or cookies and verifies grant scope, role and generation', async () => {
    let result: unknown = { stream: invitation.stream, role: 'edit', generation: 1 }
    let received: Request | undefined
    const server = Bun.serve({
        hostname: '127.0.0.1', port: 0,
        fetch(req) {
            received = new Request(req.url, { method: req.method, headers: req.headers })
            if (result === 'redirect') return Response.redirect(new URL('/other', req.url))
            return result === null ? new Response(null, { status: 403 }) : Response.json(result)
        },
    })
    try {
        const check = () => verifyInvitation(server.url.origin, invitation, AbortSignal.timeout(3000))
        expect(await check()).toEqual({ ...invitation, role: 'edit', generation: 1 })
        expect(received!.method).toBe('GET')
        expect(received!.url).toBe(server.url.origin + '/api/shares/access')
        expect(received!.headers.get('authorization')).toBe('Bearer ' + invitation.token)
        expect(received!.headers.has('cookie')).toBeFalse()
        expect(received!.headers.has('referer')).toBeFalse()
        expect(JSON.stringify(Array.from(received!.headers))).not.toContain(invitation.key)
        for (const invalid of [{ stream: 'x', role: 'view', generation: 1 }, { stream: invitation.stream, role: 'owner', generation: 1 },
            { stream: invitation.stream, role: 'view', generation: 2 }, null]) {
            result = invalid
            await expect(check()).rejects.toMatchObject({ status: 403 })
        }
        result = 'redirect'
        await expect(check()).rejects.toThrow()
        expect(received!.url).toBe(server.url.origin + '/api/shares/access')
    } finally {
        server.stop(true)
    }
})

test('the opening page is an optional fragment on both kinds of host', () => {
    const startPage = crypto.randomUUID()
    for (const relay of [configured, app]) {
        const link = new URL(shareUrl({ ...invitation, startPage }, relay, app, configured))
        expect(link.hash.startsWith(relay === app ? '#v2.' : '#v2c.')).toBeTrue()
        expect(parseInvitation(link.hash)).toEqual({ ...invitation, startPage })
        expect(parseInvitation(link.hash.replace('#v2', '#v1'))).toBeUndefined()
        for (const value of [startPage + 'x', '0'.repeat(36), '1', '']) {
            expect(parseInvitation(link.hash.replace(startPage, value))).toBeUndefined()
        }
        link.hash = ''
        expect(link.href).toBe(app + '/share')
    }
})
