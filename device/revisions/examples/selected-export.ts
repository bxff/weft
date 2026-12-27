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

function check(version: Version, permission: MockPermission) {
    permission.signal.throwIfAborted()
    if (permission.scope !== 'selected-export' || !Number.isFinite(permission.expires) || Date.now() >= permission.expires)
        throw Error('Export permission unavailable')
    if (![version.account, version.source, version.revision].every(value => value?.length) ||
        !Number.isSafeInteger(version.bytes) || version.bytes < 1 || version.bytes > 128 << 20 ||
        !/^[a-f0-9]{64}$/.test(version.sha256) ||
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

export async function importSelected(library: Library, permission: MockPermission, approved: Request) {
    const request = { ...approved }
    const validate = () => {
        if (library.id !== request.library) throw Error('Different Weft library')
        check(request, permission)
    }
    validate()
    const file = await permission.read()
    validate()
    if (!/\.rmdoc$/i.test(file.name) || file.size !== request.bytes)
        throw Error('Expected the selected notebook export')
    // The provider can change or replace its backing file. Bind ZIP
    // reads and Weft's request hash to this one reviewed snapshot.
    const bytes = await file.arrayBuffer()
    if (bytes.byteLength !== request.bytes) throw Error('Incomplete export')
    const snapshot = new Blob([bytes])
    const hash = await crypto.subtle.digest('SHA-256', bytes)
    const digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
    if (digest !== request.sha256) throw Error('Export bytes changed')
    validate()
    // Limit this experiment to native notebook pages. Do not silently
    // flatten a book or discard a referenced image without a renderer.
    const unsupported = async () => { throw Error('Renderer required') }
    return inArchive(snapshot, permission.signal, async archive => {
        validate()
        return library.importBook(request.name, request.parent, request.document, snapshot, {
            type: 'rmdoc', imageSize: unsupported, archive: {
                ...archive, pdfSheets: unsupported,
                read: async (name, limit) => {
                    validate()
                    const bytes = await archive.read(name, limit)
                    validate()
                    return bytes
                },
            },
        })
    })
}
