import { valid_asset_filename } from '../../../device/target/revisions/weft_revisions.js'
import type { PageInput, Sheet } from './page'
import { listen, mountedMode, protocol, request } from './frame-port'

export async function connectEditor(host: HTMLElement, origin: string, sheet: Sheet, input: PageInput) {
    const stop = new AbortController()
    const signal = AbortSignal.any([input.signal, stop.signal])
    signal.throwIfAborted()
    const frame = document.createElement('iframe')
    frame.title = 'Weft page editor'
    frame.referrerPolicy = 'no-referrer'
    frame.sandbox.add('allow-scripts', 'allow-same-origin', 'allow-downloads', 'allow-popups')
    frame.allow = 'clipboard-read; clipboard-write'
    frame.src = origin + '/mac-editor'
    const { port1, port2 } = new MessageChannel()
    signal.addEventListener('abort', () => frame.remove(), { once: true })
    let saving = false
    let mounted = false
    let editable = false
    let loaded = false
    let away = false
    let resume: (() => void) | undefined
    // A focused iframe can receive window events alone. Treat its
    // messages as hints and verify the transition in the parent. The tab
    // may also be frozen before either frame message can be delivered.
    function focus() {
        const active = !document.hidden && document.hasFocus()
        if (away && active && document.activeElement === frame) resume?.()
        away = !active
    }
    document.addEventListener('visibilitychange', focus, { signal })
    function disconnect() {
        if (signal.aborted) return
        stop.abort(Error('Editor disconnected. Refresh the page to reopen your draft.'))
        if (mounted) input.disconnected?.()
    }
    // The port belongs to one document, not to every page the frame may
    // navigate to. A reload must never leave an enabled Send page button.
    frame.addEventListener('load', () => {
        if (loaded) disconnect()
        loaded = true
    }, { signal })
    listen(port1, signal, async message => {
        switch (message?.op) {
            case 'closed': return disconnect()
            case 'focus': return focus()
            case 'photo':
                if (typeof message.name !== 'string' || !valid_asset_filename(message.name))
                    throw Error('Invalid photo name.')
                return input.asset(message.name, signal)
            case 'save':
                if (!editable || saving || !(message.ink instanceof Uint8Array) ||
                    !(message.overlay instanceof Uint8Array)) throw Error('Cannot save this page.')
                saving = true
                try { await input.save(message.ink, message.overlay) }
                finally { saving = false }
                return
            case 'status': {
                const value = message.value
                if (value === 'saved' || value === 'saving') input.status(value)
                else if (typeof value?.error === 'string') input.status({ error: value.error })
                return
            }
            default: throw Error('Unsupported editor request.')
        }
    })
    try {
        await new Promise<void>((resolve, reject) => {
            // Only the packaged bootstrap needs to answer here. No page
            // data, image decoding or draft saves are timed by this guard.
            const timer = setTimeout(() => fail('The local editor did not open. Refresh the page or restart Try Weft.'), 5_000)
            function cleanup() {
                clearTimeout(timer)
                window.removeEventListener('message', ready)
                signal.removeEventListener('abort', abort)
            }
            function fail(message: string) { cleanup(); reject(Error(message)) }
            const abort = () => fail('Page closed.')
            function ready(event: MessageEvent) {
                if (event.source !== frame.contentWindow || event.origin !== origin || event.data !== protocol) return
                cleanup()
                frame.contentWindow!.postMessage(protocol, origin, [port2])
                resolve()
            }
            signal.addEventListener('abort', abort, { once: true })
            window.addEventListener('message', ready)
            host.replaceChildren(frame)
        })
        const result = await request(port1, { op: 'open', sheet }, signal)
        signal.throwIfAborted()
        mounted = true
        const mode = result instanceof Uint8Array && result.length === 1 ? result[0] : undefined
        editable = !sheet.readOnly && mode === mountedMode.editable
        return {
            editable,
            previewComplete: !!sheet.readOnly && mode === mountedMode.preview,
            onReturn(listener?: () => void) { resume = listener },
            async flush() { await request(port1, { op: 'flush' }, signal) },
            dispose() { stop.abort() },
        }
    } catch (error) {
        stop.abort()
        throw error
    }
}
