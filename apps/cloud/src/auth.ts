/**
 * Auth by deployment mode: HOSTED uses Clerk JWTs; SELF-HOST uses one shared
 * password (WEFT_PASSWORD) exchanged at /api/login for an HS256 session JWT for
 * the single user 'self'. Both also accept device tokens and API keys.
 */

import { verifyToken } from '@clerk/backend'
import type { CloudStore } from './store'

export interface AuthContext {
    userId: string
    clerkIssuer?: string
    clerkAuthorizedParty?: string
    clerkOwner?: boolean
    clerkSession?: { issued: number; expires: number; firstFactorAgeMinutes: number }
    via: 'clerk' | 'device' | 'apikey' | 'selfhost'
}

/** The single user id for a self-hosted (password) deployment. */
export const SELF_HOST_USER = 'self'

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url')
const utf8 = (s: string) => new TextEncoder().encode(s)

async function hmac(secret: string, data: string): Promise<Uint8Array> {
    const key = await crypto.subtle.importKey(
        'raw',
        utf8(secret),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
    )
    return new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8(data)))
}

/** Sign a minimal HS256 session JWT for the self-host single user. */
export async function signSelfHostToken(secret: string, ttlSeconds = 60 * 60 * 24 * 30): Promise<string> {
    const now = Math.floor(Date.now() / 1000)
    const header = b64url(utf8(JSON.stringify({ alg: 'HS256', typ: 'JWT' })))
    const payload = b64url(
        utf8(JSON.stringify({ sub: SELF_HOST_USER, iat: now, exp: now + ttlSeconds })),
    )
    const data = `${header}.${payload}`
    return `${data}.${b64url(await hmac(secret, data))}`
}

/** Verify an HS256 self-host session JWT. Returns the subject or null. */
async function verifySelfHostToken(token: string, secret: string): Promise<string | null> {
    const parts = token.split('.')
    if (parts.length !== 3) return null
    const [header, payload, sig] = parts as [string, string, string]
    const expected = b64url(await hmac(secret, `${header}.${payload}`))
    // constant-time byte compare (signatures are fixed length)
    if (sig.length !== expected.length) return null
    let diff = 0
    for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i)
    if (diff !== 0) return null
    try {
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
            sub?: string
            exp?: number
        }
        if (typeof claims.exp !== 'number' || claims.exp <= Math.floor(Date.now() / 1000)) return null
        return claims.sub === SELF_HOST_USER ? SELF_HOST_USER : null
    } catch {
        return null
    }
}

/** A token refresh does not reset the first-factor age. */
export function isRecentClerkSession(auth: AuthContext, now = Math.floor(Date.now() / 1000)): boolean {
    const session = auth.clerkSession
    return auth.via === 'clerk' && !!session && session.issued <= now && now < session.expires &&
        // The claim rounds to minutes. Allow four minutes of estimated age.
        now - session.issued + session.firstFactorAgeMinutes * 60 < 4 * 60
}

function bearerToken(req: Request) {
    const value = req.headers.get('authorization')
    return value?.startsWith('Bearer ') ? value.slice(7) : null
}

export function apiKeyOf(req: Request) {
    const token = bearerToken(req)
    return req.headers.get('x-api-key') ?? (token && token.startsWith('chs_') ? token : null)
}

export async function authenticate(
    req: Request, store: CloudStore,
    { selfHostSecret, secretKey, jwtKey }: {
        selfHostSecret: string | undefined
        secretKey: string | undefined
        jwtKey: string | undefined
    },
): Promise<AuthContext | null> {
    const url = new URL(req.url)
    const encrypted = url.pathname.startsWith('/api/encrypted/')
    const deviceToken = req.headers.get('x-device-token')
    if (deviceToken) {
        const userId = encrypted && store.userForDeviceToken(deviceToken)
        return userId ? { userId, via: 'device' } : null
    }

    const apiKey = apiKeyOf(req)
    if (apiKey) {
        const userId = encrypted && store.userForApiKey(apiKey)
        return userId ? { userId, via: 'apikey' } : null
    }

    const token = bearerToken(req)
    if (!token) return null

    // Self-host: shared-password HS256 session JWT. Mutually exclusive with
    // Clerk by env (startCloud refuses to boot if both are set).
    if (selfHostSecret) {
        const sub = await verifySelfHostToken(token, selfHostSecret)
        return sub ? { userId: sub, via: 'selfhost' } : null
    }

    if (!secretKey) return null
    try {
        const payload = await verifyToken(token, { secretKey, jwtKey })
        if (!payload.sub) return null
        const firstFactor = Array.isArray(payload.fva) ? payload.fva[0] : undefined
        const clerkOwner = payload.act === undefined && typeof payload.sid === 'string' && payload.sid.length > 0
        // Self-deletion additionally needs evidence of a recent sign-in.
        const clerkSession = clerkOwner &&
            Number.isSafeInteger(payload.iat) && Number.isSafeInteger(payload.exp) &&
            typeof firstFactor === 'number' && Number.isSafeInteger(firstFactor) && firstFactor >= 0
            ? { issued: payload.iat, expires: payload.exp, firstFactorAgeMinutes: firstFactor } : undefined
        return {
            userId: payload.sub,
            via: 'clerk',
            clerkOwner,
            ...(typeof payload.iss === 'string' && { clerkIssuer: payload.iss }),
            ...(typeof payload.azp === 'string' && { clerkAuthorizedParty: payload.azp }),
            ...(clerkSession && { clerkSession }),
        }
    } catch {
        return null
    }
}
