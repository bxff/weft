type Request = { filename: string; fingerprint: string | undefined; stop: AbortController; installed?: string | undefined }

/** Keep both a loaded source and an in-flight source across unrelated journal revisions.
 * A missing or unavailable fingerprint is never grounds to skip a refresh. */
export class ImageLoads<Id> {
    private readonly requests = new Map<Id, Request>()

    start(id: Id, filename: string, fingerprint: string | undefined, src: string, placeholder: string, refresh: boolean) {
        const prior = this.requests.get(id)
        if (prior?.filename === filename) {
            if (fingerprint !== undefined && prior.fingerprint === fingerprint &&
                (!prior.installed || prior.installed === src)) return
            if (!refresh && (prior.installed === undefined || src !== placeholder)) return
        } else if (!refresh && !prior && src !== placeholder) return
        prior?.stop.abort()
        const request: Request = { filename, fingerprint, stop: new AbortController() }
        this.requests.set(id, request)
        return request
    }

    installed(id: Id, request: Request, src: string) {
        if (this.requests.get(id) === request && !request.stop.signal.aborted) request.installed = src
    }

    finished(id: Id, request: Request) {
        if (this.requests.get(id) === request && !request.installed) this.requests.delete(id)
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
