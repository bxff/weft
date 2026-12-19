import type { ShareKey } from '../../../../../device/revisions/branches'

export type Invitation = Pick<ShareKey, 'stream' | 'token' | 'key'>

function origin(input: string) {
    const url = new URL(input)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    if (input !== url.origin && input !== url.origin + '/' ||
        url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw Error('Invalid sharing origin')
    return url.origin
}

// Never take a relay address from a link or a guest's saved account settings.
// A self-host override generates a link to that installation's own shell.
export function shareUrl(invitation: Invitation, relay: string, app = location.origin,
    configured = import.meta.env.PUBLIC_CLOUD_URL || app) {
    const address = origin(relay)
    const shell = address === origin(configured) ? origin(app) : address
    const { stream, token, key } = invitation
    const fragment = (shell === address ? '#v1.' : '#v1c.') + stream + '.' + token + '.' + key
    if (!parseInvitation(fragment)) throw Error('Invalid sharing link')
    return shell + '/share' + fragment
}

export function parseInvitation(fragment: string): Invitation | undefined {
    const match = /^#v1c?\.([0-9a-f]{32})\.(weft_share_([0-9a-f]{64}))\.([0-9a-f]{64})$/.exec(fragment)
    if (!match || match[3] === match[4]) return
    return { stream: match[1]!, token: match[2]!, key: match[4]! }
}

export function publicRelay(fragment: string) {
    return origin(fragment.startsWith('#v1c.') ? import.meta.env.PUBLIC_CLOUD_URL || '' : location.origin)
}

export async function verifyInvitation(url: string, invitation: Invitation, signal: AbortSignal): Promise<ShareKey> {
    const response = await fetch(origin(url) + '/api/shares/access', {
        signal, method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        cache: 'no-store', headers: { authorization: 'Bearer ' + invitation.token },
    })
    if (!response.ok) throw Object.assign(Error('Access unavailable'), { status: response.status })
    const grant: unknown = await response.json()
    if (!grant || typeof grant !== 'object' || !('stream' in grant) || grant.stream !== invitation.stream ||
        !('role' in grant) || grant.role !== 'edit' && grant.role !== 'view' ||
        !('generation' in grant) || grant.generation !== 1) throw Object.assign(Error('Invalid grant'), { status: 403 })
    return { ...invitation, generation: 1, role: grant.role }
}
