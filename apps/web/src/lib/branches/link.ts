import { origin } from '../../../../../device/revisions/relay-access'
import type { ShareKey } from '../../../../../device/revisions/branches'

export type Invitation = Pick<ShareKey, 'stream' | 'token' | 'key'> & { startPage?: string }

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
