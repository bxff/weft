// This key never leaves the browser. After sign-out the encrypted copy
// it opens is available only through an authenticated account request.
type BrowserDevice = {
    id: string
    key: CryptoKey
    epoch: string
    root?: string
    cache?: string
    transfer?: string
}

function device(account: string, update: (stored?: BrowserDevice) => BrowserDevice | undefined) {
    return new Promise<BrowserDevice | undefined>((resolve, reject) => {
        const open = indexedDB.open('weft-browsers', 1)
        open.onupgradeneeded = () => open.result.createObjectStore('devices')
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
            const db = open.result
            const tx = db.transaction('devices', 'readwrite')
            db.close()
            const store = tx.objectStore('devices')
            const read = store.get(account)
            let next: BrowserDevice | undefined
            read.onsuccess = () => {
                try {
                    next = update(read.result)
                    if (next !== read.result) {
                        if (next) store.put(next, account)
                        else store.delete(account)
                    }
                } catch (error) {
                    tx.abort()
                    reject(error)
                }
            }
            tx.onabort = () => reject(tx.error ?? Error('Browser storage unavailable'))
            tx.oncomplete = () => resolve(next)
        }
    })
}

export async function browserDevice(account: string, current: () => boolean) {
    const local = await device(account, record => record)
    if (local) return local
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    return (await device(account, prior => {
        if (!current()) throw Error('Account changed')
        return prior ?? { id: crypto.randomUUID(), key, epoch: crypto.randomUUID() }
    }))!
}

export function cacheAccess(account: string, original: BrowserDevice, current: () => boolean, root: string, cache?: string) {
    return device(account, prior => {
        if (prior?.epoch !== original.epoch || !current()) throw Error('Account changed')
        if (prior.root && prior.root !== root) throw Error('Library changed')
        if (prior.cache === cache) return prior
        if (prior.cache !== original.cache) throw Error('Library access changed')
        const next = { ...prior, root }
        if (cache) next.cache = cache
        else delete next.cache
        return next
    })
}

// A second tab must reload the latest checkpoint before taking over.
export function saveTransfer(account: string, original: BrowserDevice, current: () => boolean, transfer?: string) {
    return device(account, prior => {
        if (!current() || prior?.epoch !== original.epoch || prior.transfer !== original.transfer)
            throw Error('Transfer changed')
        const next = { ...prior }
        if (transfer) next.transfer = transfer
        else delete next.transfer
        return next
    })
}

// Do not reset this tab’s account deletion confirmation.
export const browserTab = typeof window !== 'undefined' && globalThis.crypto?.randomUUID?.()

export async function clearBrowserAccess(account: string, forget = false) {
    await device(account, prior => {
        if (forget || !prior) return
        const next = { ...prior, epoch: crypto.randomUUID() }
        delete next.cache
        return next
    })
    if (forget && typeof BroadcastChannel !== 'undefined') {
        const tabs = new BroadcastChannel('weft-forget')
        tabs.postMessage({ account, sender: browserTab })
        tabs.close()
    }
}
