// Read-only import of the pre-log browser journal. Retain the old database
// until the unlocked client has verified both the conversion and its upload.
import { IdbStorage, type KeyValueStorage } from '../../packages/sync-engine/src/storage'

export type OldRow = {
    id: string; branch: string; parent: string; sealed: Uint8Array | null
    pending?: 'editor' | 'draft' | 'stage'
}

const digest = /^[a-f0-9]{64}$/
const scope = /^[a-f0-9]{32}$/
const invalid = () => Error('Incomplete previous browser journal')
const decode = (bytes: Uint8Array) => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))

function tips(bytes: Uint8Array) {
    const value = decode(bytes)
    // Before concurrent editors there was only one string per pointer.
    const list: unknown[] = Array.isArray(value) ? value : [value]
    if (!list.length || !list.every(id => typeof id === 'string' && digest.test(id))) throw invalid()
    return list as string[]
}

export async function readOldJournal(store: KeyValueStorage, relay: string, stream: string,
    route: (id: string, sealed: Uint8Array) => readonly string[]): Promise<OldRow[]> {
    if (!scope.test(stream)) throw invalid()
    const url = new URL(relay).origin + '/api/encrypted/' + stream
    const prefix = url + '/'
    const journalKeys = async () => (await store.keys(prefix)).map(k => k.slice(prefix.length))
        .filter(k => k === 'cursor' || k === 'editor' || /^(entry|draft|pending)\//.test(k) || digest.test(k)).sort()

    // No unencrypted headers exist for pending edits. Read the receipts,
    // packets and all pending pointers together before decoding their routes.
    const keys = await journalKeys()
    const names = [...keys.map(key => prefix + key), 'outbox/' + url]
    const disk = new Map<string, Uint8Array>()
    const add = (bytes: Uint8Array | null, index: number) => {
        if (bytes) disk.set(keys[index] ?? 'outbox', bytes)
        else if (index < keys.length) throw invalid()
    }
    if (store instanceof IdbStorage) await store.readBatch(names, add)
    else for (const [i, key] of names.entries()) add(await store.get(key), i)
    // A pre-upgrade tab may still have committed between list and read.
    if (JSON.stringify(await journalKeys()) !== JSON.stringify(keys)) throw Error('Previous browser journal changed')

    const cursor = disk.get('cursor')
    const { count, last } = cursor ? decode(cursor) : { count: 0 }
    if (!Number.isSafeInteger(count) || count !== keys.filter(k => k.startsWith('entry/')).length ||
        cursor && count < 1) throw invalid()
    const rows = new Map<string, OldRow>()
    const header = (id: string, branch: string | undefined, parent: string | undefined) => {
        if (typeof id !== 'string' || !digest.test(id) || !branch || !scope.test(branch) ||
            !parent || parent !== 'new' && !digest.test(parent)) throw invalid()
        return { id, branch, parent }
    }
    for (let i = 0; i < count; i++) {
        const entry = disk.get('entry/' + i)
        if (!entry) throw invalid()
        const { id, branch, parent } = decode(entry)
        if (rows.has(id) || i + 1 === count && id !== last) throw invalid()
        // Only an accepted body may have been evicted. The importer must
        // recover and verify it using its exact receipt before applying it.
        const sealed = disk.get(id) ?? disk.get('pending/' + id) ?? null
        rows.set(id, { ...header(id, branch, parent), sealed })
    }

    function follow(tip: string, pending: NonNullable<OldRow['pending']>) {
        const chain: OldRow[] = []
        const visiting = new Set<string>()
        for (let id = tip; id !== 'new' && !rows.has(id);) {
            const sealed = disk.get(id) ?? disk.get('pending/' + id)
            if (!sealed || visiting.has(id) || !digest.test(id)) throw invalid()
            visiting.add(id)
            const [branch, parent] = route(id, sealed)
            const row = header(id, branch, parent)
            chain.push({ ...row, sealed, pending })
            id = row.parent
        }
        // Shared parent chains and an already accepted lost reply occur once.
        for (const row of chain.reverse()) rows.set(row.id, row)
    }
    for (const name of ['editor', 'outbox', ...keys.filter(key => key.startsWith('draft/'))]) {
        const pointer = disk.get(name)
        if (pointer) for (const tip of tips(pointer)) follow(tip, name.startsWith('draft/') ? 'draft' : 'editor')
    }
    for (const key of keys) if (key.startsWith('pending/')) {
        const id = key.slice('pending/'.length)
        if (!digest.test(id)) throw invalid()
        follow(id, 'stage')
    }
    return [...rows.values()]
}
