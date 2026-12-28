const prefix = 'asset:weft/'
export const PENDING_PHOTO = prefix + 'pending'
export const photoToken = () => prefix + crypto.randomUUID()

export function nativeSource(src: string | null) {
    return src?.startsWith(prefix)
}

type Request = {
    filename: string
    fingerprint: string | undefined
    stop: AbortController
    installed?: { token: string; url: string }
    refreshed?: boolean
    failed?: boolean
}

type Photo = {
    displayed: string | undefined
    fingerprint: () => string | undefined
    read: (signal: AbortSignal, fingerprint: string | undefined) => Promise<string>
    display: (token: string | undefined) => boolean
    failed: () => void
}

/** Local to one page controller. Different views can use the same filename. */
export class ImageLoads<Id> {
    private readonly requests = new Map<Id, Request>()

    entries() { return this.requests.entries() }

    tracks(id: Id, filename: string, token: string | null) {
        const request = this.requests.get(id)
        return request?.filename === filename && token === (request.installed?.token ?? PENDING_PHOTO)
    }

    resolve(id: Id, filename: string, token: string | null) {
        const request = this.requests.get(id)
        return request?.filename === filename && request.installed?.token === token
            ? request.installed.url : null
    }

    // A clipboard file can be visible before the first save. Keep its
    // private bytes out of editor records, including Undo snapshots.
    stage(id: Id, filename: string, token: string, source: Blob, fingerprint: string | undefined) {
        this.forget(id)
        const stop = new AbortController()
        const url = URL.createObjectURL(source)
        stop.signal.addEventListener('abort', () => URL.revokeObjectURL(url), { once: true })
        this.requests.set(id, { filename, stop, fingerprint, installed: { token, url } })
    }

    private checked = false
    online(retry: (id: Id, filename: string) => void) {
        if (this.checked) return
        this.checked = true
        for (const [id, request] of this.requests) {
            if (request.failed) retry(id, request.filename)
            else if (!request.installed) request.refreshed = true
        }
    }

    async load(id: Id, filename: string, refresh: boolean, photo: Photo) {
        const prior = this.requests.get(id)
        // Text layout can revisit every image. Only a journal refresh can
        // change the attachment behind an existing native placement.
        if (!refresh && prior?.filename === filename && !prior.failed &&
            (!prior.installed || prior.installed.token === photo.displayed)) return

        let fingerprint: string | undefined
        try { fingerprint = photo.fingerprint() }
        catch { /* A reduced journal may need the original saves. Read it in full. */ }
        if (prior?.filename === filename && !prior.failed && fingerprint !== undefined && prior.fingerprint === fingerprint) {
            if (!prior.installed) {
                prior.refreshed = true
                return
            }
            if (prior.installed.token === photo.displayed) return
        }

        prior?.stop.abort()
        const request: Request = { filename, fingerprint, stop: new AbortController() }
        this.requests.set(id, request)
        const { signal } = request.stop
        // A replacement can fail or be absent. Never show the previous bytes
        // in its place while fetching the current version.
        try {
            if (photo.displayed && !photo.display(undefined)) return this.forget(id)
            for (;;) {
                let url: string
                try { url = await photo.read(signal, fingerprint) }
                catch (error) {
                    // A local-only cache miss can finish after we came online.
                    // Only retry if another refresh arrived during this read.
                    if (!request.refreshed || signal.aborted) throw error
                    request.refreshed = false
                    continue
                }
                if (signal.aborted) return
                // Only the opaque reference enters the transient tldraw store.
                // A history restore can bring back an expired reference.
                const token = photoToken()
                request.installed = { token, url }
                if (!photo.display(token) && !signal.aborted) this.forget(id)
                return
            }
        } catch {
            if (signal.aborted) return
            request.failed = true
            delete request.installed
            request.stop.abort()
            photo.failed()
        }
    }

    forget(id: Id) {
        this.requests.get(id)?.stop.abort()
        this.requests.delete(id)
    }

    clear() {
        for (const id of this.requests.keys()) this.forget(id)
    }
}

export type LocalPhoto = {
    filename: string
    bytes: Uint8Array
    fingerprint: string | undefined
}

export async function photoDigest(buffer: ArrayBuffer) {
    try {
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer))
        return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('')
    } catch { return undefined } // Fall back to reading the journal after the save.
}

export async function preparePhoto(file: File, filename: string) {
    const [photo, size] = await Promise.all([
        file.arrayBuffer().then(async buffer => {
            return { filename, bytes: new Uint8Array(buffer), fingerprint: await photoDigest(buffer) }
        }),
        createImageBitmap(file).then(bitmap => {
            try { return { width: bitmap.width, height: bitmap.height } }
            finally { bitmap.close() }
        }),
    ])
    return { photo, ...size }
}

/** A URL lives for exactly one read, including its installed lifetime. */
export async function imageObjectUrl(
    read: () => Promise<Uint8Array | undefined>, name: string, signal: AbortSignal,
    preview: boolean, fingerprint?: string, local?: LocalPhoto,
) {
    signal.throwIfAborted()
    // A commit can rebase. Only the signed file in the displayed revision
    // can authorize using bytes supplied by the original paste.
    const data = local?.filename === name && fingerprint !== undefined && local.fingerprint === fingerprint
        ? local.bytes : await read()
    signal.throwIfAborted()
    if (!data) throw Error()
    const view = data.buffer instanceof ArrayBuffer
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : data.slice()
    const blob = new Blob([view], { type: /\.png$/i.test(name) ? 'image/png' : 'image/jpeg' })
    const url = URL.createObjectURL(blob)
    const release = () => URL.revokeObjectURL(url)
    signal.addEventListener('abort', release, { once: true })
    if (preview) {
        try {
            const image = new Image()
            const cancel = () => image.removeAttribute('src')
            signal.addEventListener('abort', cancel, { once: true })
            try {
                image.src = url
                await image.decode()
                signal.throwIfAborted()
            } finally { signal.removeEventListener('abort', cancel) }
        } catch (error) {
            signal.removeEventListener('abort', release)
            if (!signal.aborted) release()
            throw error
        }
    }
    return url
}
