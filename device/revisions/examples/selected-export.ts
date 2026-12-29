// Feasibility experiment only. No vendor API, transport or credentials.
// The source has exactly one read capability. It never sees the Weft library.
import { inArchive } from '../../../apps/web/src/lib/book-archive'
import type { Library } from '../client'

type Version = { account: string; source: string; revision: string; bytes: number; sha256: string }
export type MockPermission = {
    version: Readonly<Version>
    scope: 'selected-export' | 'none'
    expires: number
    signal: AbortSignal
    read: () => Promise<File>
}

type Request = Readonly<Version & { library: string; document: string; name: string; parent: string }>

// Trusted local callbacks, independent of the source. PDF dimensions
// are in ink units, image dimensions in pixels. Neither gets the ZIP.
type Size = { width: number; height: number }
type LocalInspectors = {
    pdfSheets?: (pdf: Uint8Array) => Promise<Size[] | undefined>
    imageSize?: (image: Uint8Array) => Promise<Size>
}

function size({ width, height }: Size) {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
        throw Error('Invalid dimensions')
    return { width, height }
}

function check(version: Version, permission: MockPermission) {
    permission.signal.throwIfAborted()
    if (permission.scope !== 'selected-export' || !Number.isFinite(permission.expires) || Date.now() >= permission.expires)
        throw Error('Export permission unavailable')
    if (![version.account, version.source, version.revision].every(value => typeof value === 'string' && value.length) ||
        !Number.isSafeInteger(version.bytes) || version.bytes < 1 || version.bytes > 128 << 20 ||
        typeof version.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(version.sha256) ||
        version.account !== permission.version.account || version.source !== permission.version.source ||
        version.revision !== permission.version.revision || version.bytes !== permission.version.bytes ||
        version.sha256 !== permission.version.sha256)
        throw Error('Review this version again')
}

// The caller approves one copy and keeps this request locally through a
// lost reply. A separate approval always allocates a new Weft identity.
export function approveCopy(library: Library, permission: MockPermission, name: string, parent = ''): Request {
    const { account, source, revision, bytes, sha256 } = permission.version
    const selected = { account, source, revision, bytes, sha256 }
    check(selected, permission)
    return Object.freeze({ ...selected, library: library.id, document: crypto.randomUUID(), name, parent })
}

export async function importSelected(library: Library, permission: MockPermission, approved: Request, local: LocalInspectors = {}) {
    const request = Object.freeze({ ...approved })
    if (![request.document, request.name, request.parent].every(value => typeof value === 'string'))
        throw Error('Review this copy again')
    const fields = Object.keys(request) as (keyof Request)[]
    const { signal, expires } = permission
    const unsupported = async () => { throw Error('Renderer required') }
    const { pdfSheets = unsupported, imageSize = unsupported } = local
    const validate = () => {
        if (library.id !== request.library) throw Error('Different Weft library')
        // A request reloaded from the local retry record is no longer frozen.
        if (fields.some(key => approved[key] !== request[key])) throw Error('Review this copy again')
        if (permission.signal !== signal || permission.expires !== expires) throw Error('Export permission changed')
        check(request, permission)
    }
    const guarded = async <T>(step: () => Promise<T>) => {
        validate()
        try { return await step() }
        finally { validate() }
    }
    const file = await guarded(() => permission.read())
    if (!/\.rmdoc$/i.test(file.name) || file.size !== request.bytes)
        throw Error('Expected the selected notebook export')
    // The provider can change or replace its backing file. Bind ZIP
    // reads and Weft's request hash to this one reviewed snapshot.
    const bytes = await guarded(() => file.arrayBuffer())
    if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== request.bytes) throw Error('Incomplete export')
    const snapshot = new class extends Blob {
        // Library.importBook reads this buffer after the last inspection,
        // just before it identifies the import and starts saving.
        override arrayBuffer() { return guarded(() => super.arrayBuffer()) }
    }([bytes])
    const hash = await crypto.subtle.digest('SHA-256', bytes)
    const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
    if (digest !== request.sha256) throw Error('Export bytes changed')
    validate()
    return inArchive(snapshot, signal, async archive => {
        validate()
        return library.importBook(request.name, request.parent, request.document, snapshot, {
            // A decoder may mutate or transfer its input. Keep the checked
            // archive member intact for Weft's encrypted import.
            type: 'rmdoc',
            imageSize: image => guarded(async () => {
                const pixels = size(await imageSize(new Uint8Array(image)))
                if (!Number.isSafeInteger(pixels.width) || !Number.isSafeInteger(pixels.height))
                    throw Error('Invalid image dimensions')
                return pixels
            }),
            archive: {
                names: archive.names,
                read: (name, limit) => guarded(() => archive.read(name, limit)),
                pdfSheets: pdf => guarded(async () => {
                    const sheets = await pdfSheets(new Uint8Array(pdf))
                    if (!Array.isArray(sheets) || !sheets.length || sheets.length > 650)
                        throw Error('Unsupported PDF')
                    return Array.from(sheets, size)
                }),
            },
        })
    })
}
