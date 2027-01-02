import { temporarilyUnavailable } from '../../../../device/revisions/offline'
import { passwordKey } from './password'
import type { Access } from './keys'
import type { Enrollment, TransferProgress } from '../../../../device/revisions/client'
import { browserDevice, cacheAccess, clearBrowserAccess, saveRotation } from './trusted-browser'

const encode = (value: string) => new TextEncoder().encode(value)
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n))
const aes = (secret: Uint8Array<ArrayBuffer>) =>
    crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt', 'decrypt'])

function base64(bytes: Uint8Array) {
    let raw = ''
    for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192))
    return btoa(raw)
}

async function seal(key: CryptoKey, context: string, bytes: Uint8Array<ArrayBuffer>) {
    const iv = random(12)
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encode(context) }, key, bytes)
    const packet = new Uint8Array(12 + sealed.byteLength)
    packet.set(iv)
    packet.set(new Uint8Array(sealed), 12)
    return base64(packet)
}

async function open(key: CryptoKey, context: string, text: string) {
    const packet = Uint8Array.from(atob(text), c => c.charCodeAt(0))
    const bytes = await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: packet.subarray(0, 12), additionalData: encode(context),
    }, key, packet.subarray(12))
    return new Uint8Array(bytes)
}

export function newCode() {
    return [...random(16)].map(n => n.toString(16).padStart(2, '0')).join('').toUpperCase().match(/.{4}/g)!.join('-')
}

export function codeKey(input: string) {
    const code = input.replace(/[\s-]/g, '')
    if (!/^[a-f\d]{32}$/i.test(code)) throw Error('Invalid code')
    return aes(Uint8Array.from(code.match(/../g)!, byte => parseInt(byte, 16)))
}

export function supportsPasskeys() {
    return !!window.PublicKeyCredential && !/^[\d.:]+$/.test(location.hostname)
}

// SSO authenticates the session. Only the authenticator evaluates the PRF.
// Never serialize a WebAuthn response, which can include the PRF output.
export async function passkey(access: Access, name?: string, credentialId?: string) {
    const { signal, scope } = access
    const first = encode('weft/library/v1/' + scope.relay + '/' + (scope.clerkAccount ?? scope.owner))
    const options = { challenge: random(32), extensions: { prf: { eval: { first } } } }
    const get = (id?: ArrayBuffer) => navigator.credentials.get({ signal, publicKey: {
        ...options, userVerification: 'required',
        allowCredentials: id ? [{ id, type: 'public-key' }] : [],
    } })
    const id = credentialId ? Uint8Array.from(atob(credentialId), c => c.charCodeAt(0)).buffer : undefined
    let credential = name === undefined ? await get(id) : await navigator.credentials.create({
        signal, publicKey: {
            ...options, rp: { name: 'Weft' },
            user: { id: random(32), name, displayName: name },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
            authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        },
    })
    if (!(credential instanceof PublicKeyCredential)) throw Error('No passkey')
    const prf = credential.getClientExtensionResults().prf
    if (name !== undefined && prf?.enabled && !prf.results) credential = await get(credential.rawId)
    if (!(credential instanceof PublicKeyCredential)) throw Error('No passkey')
    const bytes = credential.getClientExtensionResults().prf?.results?.first
    if (!bytes || !access.signedIn()) throw Error('Passkey unavailable')
    const key = await aes(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    // A failed replacement must leave the old passkey usable. Only select the
    // new credential after its wrapped key has been saved.
    return { key, credential: base64(new Uint8Array(credential.rawId)) }
}

export async function newPassword(value: string, signal: AbortSignal) {
    if (value.length < 15 || value.length > 1024) throw Error('Choose a longer password')
    const salt = random(16)
    return { salt: base64(salt), key: await passwordKey(value, salt, signal) }
}

type Secret = CryptoKey | Awaited<ReturnType<typeof passkey>> | Awaited<ReturnType<typeof newPassword>>
type Device = Awaited<ReturnType<typeof browserDevice>>
type StorageAmount = { bytes: number; limit: number }
export type StorageUsage = StorageAmount & { combined?: StorageAmount & { active: number } }
type Account = {
    existing: boolean; root?: string; tag?: string; envelope?: string
    generation?: number; import?: boolean; transferring?: boolean; usage?: StorageUsage
}
type Slots = Record<string, string>
type Method = 'password' | 'passkey' | 'recovery' | 'link'

async function account(access: Access, change?: Enrollment | { requestTransfer: true }): Promise<Account> {
    const response = await fetch(access.scope.relay + '/api/account/library', {
        method: 'POST', credentials: 'omit', redirect: 'error', cache: 'no-store',
        signal: AbortSignal.any([access.signal, AbortSignal.timeout(12_000)]),
        headers: { authorization: 'Bearer ' + await access.token(), 'content-type': 'application/json' },
        body: JSON.stringify(change ?? null),
    })
    if (!response.ok) throw Object.assign(Error('Could not check library access'), { status: response.status })
    const result: Account = await response.json()
    if (!access.current() || typeof result?.existing !== 'boolean') throw Error('Account changed')
    if (result.generation !== undefined && (!Number.isSafeInteger(result.generation) || result.generation < 0) ||
        result.import !== undefined && typeof result.import !== 'boolean') throw Error('Invalid library state')
    return result
}

function unpack(envelope: string): [string, Slots] {
    const pair = JSON.parse(envelope)
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' ||
        !pair[1] || typeof pair[1] !== 'object' || Array.isArray(pair[1])) throw Error('Invalid access record')
    return [pair[0], pair[1]]
}

// One encrypted profile contains the existing revision pins. Each approved
// browser and sign-in method wraps only its random 32-byte key.
export class LibraryAccess {
    private constructor(private session: Access, private device: Device, private record: Account) {}

    static async load(session: Access, allowOffline = false) {
        let device = await browserDevice(session.scope.key, session.current)
        const cached = (): Account => device.cache ? JSON.parse(device.cache) : { existing: true }
        let record: Account
        // Only the library reader can use a device-only envelope. It has
        // no account tag or recovery slots for Settings to display or edit.
        if (session.localOnly || !navigator.onLine) {
            if (!allowOffline) throw Error('Account settings unavailable offline')
            record = cached()
        }
        else try { record = await account(session) }
        catch (cause) {
            if (!allowOffline || !device.cache || !session.current() ||
                !(cause instanceof TypeError || (cause as Error).name === 'TimeoutError' || temporarilyUnavailable(cause))) throw cause
            record = cached()
        }
        // A restore without the original primary clears enrollment.
        // Keep the original root pinned while the owner proves access again.
        if (!session.current() || device.root && record.root !== device.root &&
            !(record.existing && !record.root && !record.envelope)) throw Error('Account changed')
        const generation = record.generation ?? 0
        if (record.envelope && generation < (device.generation ?? 0)) throw Error('Library key changed')
        if (device.cache && record.root && record.envelope && !unpack(record.envelope)[1][device.id])
            device = (await cacheAccess(session.scope.key, device, session.current, record.root, generation))!
        return new LibraryAccess(session, device, record)
    }

    async transferProgress() {
        if (!this.device.rotation) return
        const bytes = await open(this.device.key, this.context('rotation/v3'), this.device.rotation)
        return JSON.parse(new TextDecoder().decode(bytes)) as TransferProgress
    }

    async saveProgress(progress?: TransferProgress) {
        // A receipt includes the entire selection. Persist its boundaries and
        // at most 128 intermediate steps. A reload rechecks the unsaved suffix.
        const receipt = progress?.receipt
        if (receipt && receipt.verified > 0 && receipt.verified < receipt.pins.length &&
            receipt.verified % Math.ceil(receipt.pins.length / 128) !== 0) return
        const { scope, signedIn } = this.session
        const sealed = progress && await seal(this.device.key, this.context('rotation/v3'), encode(JSON.stringify(progress)))
        this.device = (await saveRotation(scope.key, this.device, signedIn, sealed))!
    }

    get timingEpoch() { return this.device.epoch }
    get generation() { return this.record.generation ?? 0 }
    // Cached access has no fresh server decision about an unfinished import.
    get convert() { return this.record.import }
    get transferring() { return this.record.transferring === true && !this.enrolled }
    async transfer() {
        if (!this.transferring || !this.session.signedIn()) throw Error('Sign in to finish setup')
        const {file,ticket} = await account(this.session, { requestTransfer:true }) as Account & { file?:unknown; ticket?:string }
        if (!this.session.signedIn() || !file || typeof ticket !== 'string') throw Error('Library changed')
        return { file:JSON.stringify(file), ticket }
    }
    get usage() { return this.record.usage }
    get existing() { return this.record.existing }
    get enrolled() { return !!this.record.envelope }
    get password() { return !!this.slots.password }
    get passkey() { return !!this.slots.passkey }
    get credential() { return this.slots.credential }
    get recovery() { return !!this.slots.recovery }
    get recognized() { return !!this.slots[this.device.id] }
    get canRestoreHere() { return this.existing && !this.enrolled && !!this.device.cache && this.session.signedIn() }
    private get slots() { return this.record.envelope ? unpack(this.record.envelope)[1] : {} as Slots }

    private context(root: string) {
        const { relay, owner, clerkAccount } = this.session.scope
        return JSON.stringify(['weft-library-v1', relay, clerkAccount ?? owner, root])
    }

    private async read(name = this.device.id, key = this.device.key, { root, envelope } = this.record) {
        if (!envelope || !root) throw Error('No saved library')
        const [box, slots] = unpack(envelope)
        const aad = this.context(root)
        const secret = await open(key, aad + name, slots[name]!)
        if (name === 'link' && (secret.length !== 40 || new DataView(secret.buffer).getFloat64(32) < Date.now()))
            throw Error('Expired code')
        const master = secret.slice(0, 32)
        const data = await open(await aes(master), aad, box)
        const file = new TextDecoder('utf-8', { fatal: true }).decode(data)
        if (!this.session.current() || JSON.parse(file).library !== root) throw Error('Library changed')
        return { file, master, box, slots, aad }
    }

    async remember() {
        const { root, envelope } = this.record
        if (!root || !envelope || !this.session.signedIn()) return
        const { scope, current } = this.session
        // The offline copy only needs this browser's slot. Changes to another
        // device or a recovery code in a second tab leave it untouched.
        const [box, slots] = unpack(envelope)
        const id = this.device.id
        if (!slots[id]) throw Error('Browser no longer registered')
        const generation = this.generation
        const cache = JSON.stringify({ existing: true, root, generation, envelope: JSON.stringify([box, { [id]: slots[id] }]) })
        this.device = (await cacheAccess(scope.key, this.device, current, root, generation, cache))!
    }

    async saved() {
        if (!this.recognized) return
        return (await this.read()).file
    }

    async sameProfile() {
        // Adding a browser or changing a password only changes the slots.
        // Rotation replaces the encrypted profile itself.
        const fresh = await account(this.session)
        return fresh.root === this.record.root && (fresh.generation ?? 0) === this.generation && !!fresh.envelope && !!this.record.envelope &&
            unpack(fresh.envelope)[0] === unpack(this.record.envelope)[0]
    }

    async recoveryFile() {
        if (!this.canRestoreHere) throw Error('No local key')
        const prior: Account = JSON.parse(this.device.cache!)
        if (prior.root !== this.device.root) throw Error('Library changed')
        return (await this.read(this.device.id, this.device.key, prior)).file
    }

    async createApiKey(label: string) {
        const { scope, token, signal } = this.session
        const { openBrowser } = await import('../../../../device/revisions/client')
        const file = await this.saved()
        if (!file) throw Error('Open your library on this browser first.')
        const library = await openBrowser(file, scope.relay, token, signal, scope.key, 'online', undefined,
            { generation: this.generation, convert: this.convert })
        if ('book' in library) {
            library.book.close()
            throw Error('Expected a library.')
        }
        try {
            const issued = await this.session.create(label, this.record.tag ?? null).catch(() => {
                throw Error('No key received. Revoke any new key in the list and reload to try again.')
            })
            try {
                return { id: issued.id, key: library.apiKey(issued.key) }
            } catch (error) {
                await this.session.revoke('key', issued.id).catch(() => {})
                throw error
            }
        } finally { library.close() }
    }

    private async replace(file: string, box: string, slots: Slots, commit = false) {
        const { library: root, revision: anchor } = JSON.parse(file)
        const envelope = JSON.stringify([box, slots])
        const payload: Enrollment = { root, anchor, before: this.record.tag ?? null, envelope, generation: this.generation }
        if (!commit) {
            const stored = await account(this.session, payload).catch(async cause => {
                // A one-use code may have been consumed before the response was lost.
                if (!(cause instanceof TypeError) && cause?.name !== 'TimeoutError' &&
                    !(cause?.status >= 500 && cause.status !== 507)) throw cause
                return account(this.session)
            })
            if (stored.root !== root || (stored.generation ?? 0) !== payload.generation || stored.envelope !== envelope)
                throw Error('Could not verify access')
            this.record = stored
        }
        return payload
    }

    // For a new library or rotation, hand this to the SDK before publication.
    async prepare(file: string, method: Exclude<Method, 'link'>, secret: Secret, commit = true) {
        if (commit && this.record.existing && !this.transferring) {
            // Another browser may have joined since Settings opened. Rotate
            // only while this browser can still open the current profile.
            const fresh = await account(this.session)
            if (!fresh.envelope || !this.record.envelope || (fresh.generation ?? 0) !== this.generation ||
                unpack(fresh.envelope)[0] !== unpack(this.record.envelope)[0]) throw Error('Library key changed')
            this.record = fresh
            await this.read()
        }
        const root: string = JSON.parse(file).library
        if (this.record.root && this.record.root !== root || this.device.root && this.device.root !== root) throw Error('Library changed')
        const aad = this.context(root)
        const master = random(32)
        const box = await seal(await aes(master), aad, encode(file))
        const key = 'key' in secret ? secret.key : secret
        const slot = await seal(key, aad + method, master)
        const trial = await open(key, aad + method, slot)
        if (new TextDecoder().decode(await open(await aes(trial), aad, box)) !== file) throw Error('Invalid recovery method')
        const browser = await seal(this.device.key, aad + this.device.id, master)
        const slots: Slots = { [method]: slot, [this.device.id]: browser }
        if ('credential' in secret) slots.credential = secret.credential
        if ('salt' in secret) slots.salt = secret.salt
        const update = await this.replace(file, box, slots, commit)
        if (!commit) await this.remember()
        return update
    }

    async confirm(file: string) {
        this.record = await account(this.session)
        if (await this.saved() !== file) throw Error('Could not verify the new library')
        await this.remember()
    }

    async connect(method: Method, secret: string | CryptoKey) {
        // Refresh before consuming a code generated after this page opened.
        this.record = await account(this.session)
        const key = typeof secret !== 'string' ? secret : method === 'password'
            ? await passwordKey(secret, this.passwordSalt(), this.session.signal) : await codeKey(secret)
        const { file, master, box, slots, aad } = await this.read(method, key)
        if (method === 'link') delete slots.link
        slots[this.device.id] = await seal(this.device.key, aad + this.device.id, master)
        await this.replace(file, box, slots)
        return file
    }

    private passwordSalt() {
        const { salt } = this.slots
        if (salt?.length !== 24) throw Error('No password')
        return Uint8Array.from(atob(salt), c => c.charCodeAt(0))
    }

    async add(method: Method, secret: string | Secret) {
        const key = typeof secret === 'string' ? await codeKey(secret) : 'key' in secret ? secret.key : secret
        const fresh = await account(this.session)
        // New browser slots are fine. Never adopt a changed sign-in method
        // behind the Settings form, even when generating a one-use link.
        const before = this.slots, after = fresh.envelope && unpack(fresh.envelope)[1]
        if (!after || ['password', 'passkey', 'recovery'].some(name => before[name] !== after[name]))
            throw Object.assign(Error('Sign-in method changed'), { status: 409 })
        this.record = fresh
        const { file, master, box, slots, aad } = await this.read()
        const bytes = new Uint8Array(method === 'link' ? 40 : 32)
        bytes.set(master)
        if (method === 'link') new DataView(bytes.buffer).setFloat64(32, Date.now() + 10 * 60_000)
        if (typeof secret !== 'string' && 'credential' in secret) slots.credential = secret.credential
        if (typeof secret !== 'string' && 'salt' in secret) slots.salt = secret.salt
        slots[method] = await seal(key, aad + method, bytes)
        await this.replace(file, box, slots)
        await this.remember()
    }

    async forget() {
        try {
            this.record = await account(this.session)
            const { file, box, slots } = await this.read()
            delete slots[this.device.id]
            await this.replace(file, box, slots)
        } finally { await clearBrowserAccess(this.session.scope.key, true) }
    }
}
