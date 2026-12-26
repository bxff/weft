import type { BranchKey, ShareKey } from './branches'

export function origin(url: string) {
    const target = new URL(url)
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
    if (target.protocol !== 'https:' && !(local && target.protocol === 'http:')) throw Error('Use an HTTPS relay')
    if (target.origin !== url && target.origin + '/' !== url) throw Error('Expected a relay origin')
    return target.origin
}

export async function verifyInvitation(url: string, invitation: BranchKey & {token:string}, signal: AbortSignal): Promise<ShareKey> {
    const { token, stream, key } = invitation
    if (!/^weft_share_[0-9a-f]{64}$/.test(token) || !/^[0-9a-f]{32}$/.test(stream) ||
        !/^[0-9a-f]{64}$/.test(key) || token === 'weft_share_' + key) throw Error('Invalid share link')
    const response = await fetch(origin(url) + '/api/shares/access', {
        signal, method: 'GET', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        cache: 'no-store', headers: { authorization: 'Bearer ' + token },
    })
    if (!response.ok) throw Object.assign(Error('Access unavailable'), { status: response.status })
    const grant: unknown = await response.json()
    if (!grant || typeof grant !== 'object' || !('stream' in grant) || grant.stream !== stream ||
        !('role' in grant) || grant.role !== 'edit' && grant.role !== 'view' ||
        !('generation' in grant) || grant.generation !== 1) throw Object.assign(Error('Invalid grant'), { status: 403 })
    return { token, stream, key, generation: 1, role: grant.role }
}
