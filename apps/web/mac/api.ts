import type { MacItem } from '../../cli/src/mac-library'
import type { openSheet } from '../../cli/src/mac-drafts'

export type Item = MacItem
type Sheet = Awaited<ReturnType<typeof openSheet>>
export type Paper = Sheet | (Pick<Sheet, 'version' | 'content' | 'ink' | 'overlay'> &
    Partial<Omit<Sheet, 'state' | 'base'>> & { state: 'detached'; base?: never })

// The launch key never travels in an HTTP URL, referrer or page title.
const fragment = location.hash.slice(1)
if (fragment) {
    history.replaceState(null, '', '/')
    if (/^[a-f0-9]{64}$/.test(fragment)) sessionStorage.setItem('weft.mac', fragment)
}
const key = sessionStorage.getItem('weft.mac')

export async function call<T>(action: string, data: Record<string, string> = {}, signal?: AbortSignal): Promise<T> {
    if (!key) throw Error('Run the Terminal command to open Weft.')
    let response: Response
    try {
        response = await fetch('/api/' + action, {
            method: 'POST', credentials: 'omit', redirect: 'error', signal,
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
            body: JSON.stringify(data),
        })
    } catch {
        throw Error('Keep this tab open. Run the Terminal command again to reopen Weft.')
    }
    if (!response.ok) throw Error((await response.json()).error || 'Couldn’t read the local copy.')
    return action === 'asset' ? new Uint8Array(await response.arrayBuffer()) as T : response.json()
}

export function decode(data: string) {
    const bytes = atob(data)
    const out = new Uint8Array(bytes.length)
    for (let i = 0; i < bytes.length; i++) out[i] = bytes.charCodeAt(i)
    return out
}

export function encode(data: Uint8Array) {
    let text = ''
    for (let i = 0; i < data.length; i += 32768)
        text += String.fromCharCode(...data.subarray(i, i + 32768))
    return btoa(text)
}

export function explain(error: unknown) {
    return error instanceof Error ? error.message : 'The page could not be opened.'
}
