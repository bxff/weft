import type { Actions, Sheet } from './page'
import type { LocalTiming } from '../../../packages/sync-engine/src/local-timing'

// Both origins are chosen by the same loopback server at launch. Never
// infer the connection peer from a URL, referrer or incoming message.
export function localPeer() {
    const origin = document.querySelector<HTMLMetaElement>('meta[name="weft-peer"]')?.content
    if (!origin || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || origin === location.origin)
        throw Error('Restart Try Weft to reconnect the local editor.')
    return origin
}

// The initial handshake contains no document data. Subsequent messages go
// to the one frame holding the port, even if its window later navigates.
export const protocol = 'weft-mac-page/1'
// The editor can mount a read-only page even when a photo failed.
export const mountedMode = { partial: 0, editable: 1, preview: 2 } as const
export type Request =
    | { op: 'open'; sheet: Sheet }
    | { op: 'flush' | 'closed' | 'focus' }
    | { op: 'photo'; name: string }
    | { op: 'save'; ink: Uint8Array; overlay: Uint8Array }
    | { op: 'measure'; enabled: boolean }
    | { op: 'measuring' }
    | { op: 'timing'; row: LocalTiming }
    | { op: 'status'; value: Parameters<Actions['status']>[0] }

export function request(port: MessagePort, message: Request, signal: AbortSignal) {
    signal.throwIfAborted()
    return new Promise<Uint8Array | undefined>((resolve, reject) => {
        const { port1, port2 } = new MessageChannel()
        const timer = setTimeout(() => finish(Error('The editor stopped responding. Reopen the saved draft.')), 60_000)
        function finish(error?: Error, data?: Uint8Array) {
            clearTimeout(timer)
            signal.removeEventListener('abort', cancel)
            port1.close()
            if (error) reject(error)
            else resolve(data)
        }
        const cancel = () => finish(signal.reason)
        signal.addEventListener('abort', cancel, { once: true })
        port1.onmessage = ({ data }) => {
            if (data?.ok === true) finish(undefined, data.bytes)
            else finish(Error(data?.error || 'The page request failed.'))
        }
        try { port.postMessage(message, [port2]) }
        catch { finish(Error('Could not contact the editor.')) }
    })
}

export function listen(port: MessagePort, signal: AbortSignal, handle: (msg: Request) => Promise<void | Uint8Array | undefined>) {
    port.onmessage = async ({ data, ports }) => {
        const reply = ports[0]
        try {
            signal.throwIfAborted()
            const bytes = await handle(data)
            reply?.postMessage({ ok: true, bytes })
        } catch (error) {
            reply?.postMessage({ error: error instanceof Error ? error.message : 'Page request failed.' })
        } finally { reply?.close() }
    }
    signal.addEventListener('abort', () => port.close(), { once: true })
}
