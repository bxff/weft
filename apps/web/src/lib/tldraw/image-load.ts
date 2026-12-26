type Request = {
    filename: string
    fingerprint: string | undefined
    stop: AbortController
    installed?: string
    refreshed?: boolean
    failed?: boolean
}

type Photo = {
    displayed: string | undefined
    fingerprint: () => string | undefined
    read: (signal: AbortSignal) => Promise<string>
    display: (url: string | undefined) => void
    failed: () => void
}

/** Local to one page controller. Different views can use the same filename. */
export class ImageLoads<Id> {
    private readonly requests = new Map<Id, Request>()

    entries() { return this.requests.entries() }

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
        if (!refresh && (!prior || prior.filename === filename)) {
            if (photo.displayed || (prior && !prior.failed && !prior.installed)) return
        }

        let fingerprint: string | undefined
        try { fingerprint = photo.fingerprint() }
        catch { /* A reduced journal may need the original saves. Read it in full. */ }
        if (prior?.filename === filename && !prior.failed && fingerprint !== undefined && prior.fingerprint === fingerprint) {
            if (!prior.installed) {
                prior.refreshed = true
                return
            }
            if (prior.installed === photo.displayed) return
        }

        prior?.stop.abort()
        const request: Request = { filename, fingerprint, stop: new AbortController() }
        this.requests.set(id, request)
        const { signal } = request.stop
        // A replacement can fail or be absent. Never show the previous bytes
        // in its place while fetching the current version.
        try {
            if (photo.displayed) photo.display(undefined)
            for (;;) {
                let url: string
                try { url = await photo.read(signal) }
                catch (error) {
                    // A local-only cache miss can finish after we came online.
                    // Only retry if another refresh arrived during this read.
                    if (!request.refreshed || signal.aborted) throw error
                    request.refreshed = false
                    continue
                }
                if (signal.aborted) return
                photo.display(url)
                request.installed = url
                return
            }
        } catch {
            if (signal.aborted) return
            request.failed = true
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

export async function imageDataUrl(read: () => Promise<Uint8Array | undefined>, name: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    const data = await read()
    // No allocation or base64 conversion after an uncancellable local read.
    signal.throwIfAborted()
    if (!data) throw Error()
    const blob = new Blob([data.slice()], { type: /\.png$/i.test(name) ? 'image/png' : 'image/jpeg' })
    return new Promise((resolve, reject) => {
        const reader = new FileReader()
        const cancel = () => { reader.abort(); reject(signal.reason) }
        const cleanup = () => signal.removeEventListener('abort', cancel)
        reader.onload = () => { cleanup(); signal.aborted ? reject(signal.reason) : resolve(reader.result as string) }
        reader.onerror = () => { cleanup(); reject(reader.error) }
        reader.onabort = () => { cleanup(); reject(signal.reason) }
        signal.addEventListener('abort', cancel, { once: true })
        try { reader.readAsDataURL(blob) }
        catch (error) { cleanup(); reject(error) }
    })
}
