import { expect, test } from 'bun:test'
import { marked } from 'marked'
import { embedPresentation, parseInvitation, shareLinks, shareUrl } from './link'
import { verifyInvitation } from '../../../../../device/revisions/relay-access'

const invitation = { token: 'weft_share_' + 'a'.repeat(64), stream: 'c'.repeat(32), key: 'b'.repeat(64) }
const app = 'https://app.example.invalid'
const configured = 'https://relay.example.invalid'

test('the first picture catalogue stays a single-page snapshot and unmarked links stay ordinary', () => {
    const old = { weftEmbed: 1 }
    const pages = [crypto.randomUUID()]
    const start = pages[0]!
    expect(embedPresentation(old, pages, 1)).toEqual({ mode: 'snapshot', scope: 'page', start })
    expect(embedPresentation(old, pages, 2)).toBeUndefined()
    expect(embedPresentation(old, [...pages, crypto.randomUUID()], 1)).toBeUndefined()
    expect(embedPresentation({ ...old, weftScope: 'all' }, pages, 1)).toBeUndefined()
    expect(embedPresentation({ fileType: 'notebook' }, pages, 1)).toBeUndefined()
    for (const mode of ['edit', 'live', 'snapshot'] as const) {
        const data = { weftEmbed: mode, weftScope: 'all', weftStart: start }
        expect(embedPresentation(data, pages, 1)).toEqual({ mode, scope: 'all', start })
        expect(embedPresentation(data, [], 1)).toBeUndefined()
        expect(embedPresentation({ ...data, weftStart: undefined }, pages, 1)).toBeUndefined()
    }
})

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

test('only an explicitly shared embed offers HTML, with the same scoped invitation', () => {
    const view = { ...invitation, role: 'view' as const, generation: 1 as const, snapshot: 1234 }
    const focus = { id: crypto.randomUUID(), number: 2, total: 3, only: true, embed: 'snapshot' as const }
    for (const relay of [app, configured, 'https://self-host.example.invalid']) {
        const { url, embed } = shareLinks({ ...view, focus }, relay, app, configured)
        expect(url).toBe(shareUrl(invitation, relay, app, configured))
        const src = new URL(/src="([^"]+)"/.exec(embed!)![1]!)
        expect(src.origin).toBe(new URL(url).origin)
        expect(src.pathname + src.search).toBe('/share?embed')
        expect(parseInvitation(src.hash)).toEqual(invitation)
        expect(src.hash).toBe(new URL(url).hash)
        expect(embed).not.toContain(focus.id)
        expect(embed).toContain('referrerpolicy="no-referrer"')
        expect(embed).toContain('sandbox="allow-scripts allow-same-origin"')
        // Exercise Markdown's raw HTML block rule with the local parser.
        // No wiki account or network request is needed for this check.
        expect(marked.parse('Notes\n\n' + embed + '\n\nMore')).toContain(embed!)
        expect(marked.parse(url)).not.toContain('<iframe')
    }
    const page = { id: focus.id, number: 1, total: 1, only: true }
    // Old live links, old snapshots, ordinary page previews, whole books and
    // editor invitations must never become image embeds by inference.
    for (const link of [
        { ...invitation, role: 'view' as const, generation: 1 as const },
        view, { ...view, focus: page },
        { ...invitation, role: 'view' as const, generation: 1 as const, focus },
        { ...view, role: 'edit' as const, focus },
    ]) expect(shareLinks(link, configured, app, configured).embed).toBeUndefined()
    const full = shareLinks({ ...view, focus: { id: focus.id, number: 2, total: 3, only: false } }, app, app, configured)
    expect(full.embed).toBeUndefined()
    expect(parseInvitation(new URL(full.url).hash)?.startPage).toBe(focus.id)
})

test('mutable embeds use their existing role and omit source page IDs even for whole books', () => {
    const grant = { ...invitation, generation: 1 as const }
    for (const only of [true, false]) {
        const page = { id: crypto.randomUUID(), number: 2, total: 3, only }
        for (const role of ['view', 'edit'] as const) {
            const mode: 'edit' | 'live' = role === 'edit' ? 'edit' : 'live'
            const link = { ...grant, role, focus: { ...page, embed: mode } }
            const { embed, url } = shareLinks(link, configured, app, configured)
            const frame = new URL(/src="([^"]+)"/.exec(embed!)![1]!)
            expect(parseInvitation(frame.hash)).toEqual(invitation)
            expect(frame.hash).toBe(new URL(url).hash)
            expect(frame.search).toBe(role === 'edit' ? '?embed=edit' : '?embed')
            expect(embed!.includes('allow-downloads')).toBe(role === 'edit')
            expect(embed).not.toContain(page.id)
            expect(embed).toContain(only ? 'Weft page' : 'Weft notebook')
            expect(shareLinks({ ...link, snapshot: 42 }, app, app, configured).embed).toBeUndefined()
            expect(shareLinks({ ...link, role: role === 'edit' ? 'view' : 'edit' }, app, app, configured).embed).toBeUndefined()
        }
    }
})
