import { origin } from '../../../../../device/revisions/relay-access'
import type { ShareKey, StoredLink } from '../../../../../device/revisions/branches'

export type Invitation = Pick<ShareKey, 'stream' | 'token' | 'key'> & { startPage?: string }

// The first embed catalogue stored only a numeric marker. Accept it
// exclusively as a one-save, single-page picture.
export function embedPresentation(data: Record<string, unknown>, pages: readonly string[], saves: number) {
    const legacy = data.weftEmbed === 1
    const mode = legacy ? 'snapshot' : data.weftEmbed
    const scope = legacy ? 'page' : data.weftScope
    const start = legacy ? pages[0] : data.weftStart
    if (legacy && (data.weftScope !== undefined || data.weftStart !== undefined) ||
        mode !== 'snapshot' && mode !== 'live' && mode !== 'edit' ||
        mode === 'snapshot' && saves !== 1 ||
        scope !== 'page' && scope !== 'all' || scope === 'page' && pages.length !== 1 ||
        typeof start !== 'string' || !pages.includes(start)) return
    return { mode, scope, start } as const
}

// Never take a relay address from a link or a guest's saved account settings.
// A self-host override generates a link to that installation's own shell.
export function shareUrl(invitation: Invitation, relay: string, app = location.origin,
    configured = import.meta.env.PUBLIC_CLOUD_URL || app) {
    const address = origin(relay)
    const shell = address === origin(configured) ? origin(app) : address
    const { stream, token, key, startPage } = invitation
    const version = (startPage === undefined ? '#v1' : '#v2') + (shell === address ? '.' : 'c.')
    const fragment = version + stream + '.' + (startPage === undefined ? '' : startPage + '.') + token + '.' + key
    if (!parseInvitation(fragment)) throw Error('Invalid sharing link')
    return shell + '/share' + fragment
}

// Only the verified owner record knows how a preview was made. A v1 URL
// alone could also open a whole book, a live view or an editing branch.
export function shareLinks(link: StoredLink, relay: string, app = location.origin,
    configured = import.meta.env.PUBLIC_CLOUD_URL || app) {
    const { focus, stream, token, key } = link
    const start = focus && !focus.embed && !focus.only && focus.total > 1 ? { startPage: focus.id } : {}
    const url = shareUrl({ stream, token, key, ...start }, relay, app, configured)
    if (!focus?.embed || (focus.embed === 'edit') !== (link.role === 'edit') ||
        (focus.embed === 'snapshot') !== (link.snapshot !== undefined)) return { url }
    const frame = new URL(url)
    const edit = link.role === 'edit'
    frame.search = edit ? '?embed=edit' : '?embed'
    const src = frame.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
    const title = `Weft ${focus.only ? 'page' : 'notebook'} ${edit ? 'editor' : 'preview'}`
    const permissions = edit ? ' allow-downloads' : ''
    const embed = `<iframe title="${title}" src="${src}" width="100%" height="620" style="border:0" loading="lazy" referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin${permissions}"></iframe>`
    return { url, embed }
}

export function parseInvitation(fragment: string): Invitation | undefined {
    const match = /^#v([12])c?\.([0-9a-f]{32})\.(?:([0-9a-fA-F-]{36})\.)?(weft_share_([0-9a-f]{64}))\.([0-9a-f]{64})$/.exec(fragment)
    if (!match || match[5] === match[6]) return
    const startPage = match[3]
    if ((match[1] === '2') !== !!startPage ||
        startPage && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(startPage)) return
    return { stream: match[2]!, token: match[4]!, key: match[6]!, ...(startPage && { startPage }) }
}

export function publicRelay(fragment: string) {
    return origin(/^#v[12]c\./.test(fragment) ? import.meta.env.PUBLIC_CLOUD_URL || '' : location.origin)
}
