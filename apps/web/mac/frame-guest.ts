import { mountCanvas } from './editor'
import { listen, mountedMode, protocol, request } from './frame-port'
import { listenTimings } from '../../../packages/sync-engine/src/local-timing'

// The packaged editor pins its exact companion. The older website entry
// still accepts the ephemeral loopback port of an already installed client.
export function receivePage(host: HTMLElement, menu: HTMLElement, origin?: string) {
    const stop = new AbortController()
    const { signal } = stop
    let editor: Awaited<ReturnType<typeof mountCanvas>> | undefined
    let opened = false
    function connect(event: MessageEvent) {
        const port = event.ports[0]
        if (!port || event.data !== protocol || event.source !== parent ||
            !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(event.origin) || (origin && origin !== event.origin)) return
        window.removeEventListener('message', connect)
        window.addEventListener('pagehide', () => port.postMessage({ op: 'closed' }), { once: true, signal })
        const focus = () => port.postMessage({ op: 'focus' })
        window.addEventListener('blur', focus, { signal })
        window.addEventListener('focus', focus, { signal })
        let unsubscribe: (() => void) | undefined
        signal.addEventListener('abort', () => unsubscribe?.(), { once: true })
        listen(port, signal, async message => {
            if (message.op === 'flush' && editor) return editor.flush()
            if (message.op === 'measure' && origin && editor && !editor.readOnly) {
                // Replacing the listener invalidates any unfinished edit.
                // Acknowledge on this same ordered port after preceding rows.
                unsubscribe?.()
                unsubscribe = message.enabled ? listenTimings(row => port.postMessage({ op: 'timing', row })) : undefined
                port.postMessage({ op: 'measuring' })
                return
            }
            if (message.op !== 'open' || opened) throw Error('Reopen this page on your Mac.')
            opened = true
            let complete = true
            editor = await mountCanvas(host, {
                ...message.sheet, signal, menuTarget: menu,
                asset: (name, active) => request(port, { op: 'photo', name }, active ?? signal),
                async save(ink, overlay) { await request(port, { op: 'save', ink, overlay }, signal) },
                status(value) {
                    if (typeof value === 'object') complete = false
                    port.postMessage({ op: 'status', value })
                },
            })
            // Confirm the actual mounted mode after journal fallback and
            // validation of all projected marks and required photos.
            if (!complete) return Uint8Array.of(mountedMode.partial)
            return Uint8Array.of(editor.readOnly ? mountedMode.preview : mountedMode.editable)
        })
    }
    window.addEventListener('message', connect, { signal })
    parent.postMessage(protocol, origin ?? '*')
    return () => stop.abort()
}
