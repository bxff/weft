// Read-only import of the pre-log browser journal. Retain the old database
// until the unlocked client has verified both the conversion and its upload.
import type { Stream } from './stream'
import { Vault } from '../target/revisions/weft_revisions.js'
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

export class PreviousEdits extends Error {
    override name = 'PreviousEdits'
    constructor(recover: boolean) {
        super(recover
            ? 'This browser still has older edits that need recovery. Keep this browser’s site data and contact support before continuing.'
            : 'An older tab has unsynced edits. Save and close older tabs, then reconnect here and try again. Keep this browser’s site data.')
    }
}

// A v2 tab can advance after the v3 import, even after a different device
// rotates the library key. Read small pointers only. Old ciphertext stays
// untouched, including after we have verified the exact tips on the relay.
export async function previousEdits(root: Stream) {
    const base = root.relay + '/api/encrypted/'
    const store = root.store
    const refs = new Map<string, Set<string>>()
    const pointers: string[] = []
    function add(library: string, id: string) {
        if (!scope.test(library) || !digest.test(id)) throw new PreviousEdits(true)
        if (!refs.has(library)) refs.set(library, new Set())
        refs.get(library)!.add(id)
    }
    for (const name of await store.keys(base)) {
        const [library, kind, id] = name.slice(base.length).split('/')
        if (kind === 'pending') add(library!, id!)
        if (kind === 'editor' || kind === 'draft') pointers.push(name)
    }
    pointers.push(...await store.keys('outbox/' + base))
    function collect(value: Uint8Array | null, index: number) {
        if (!value) throw new PreviousEdits(false)
        const name = pointers[index]!
        const library = name.slice(name.indexOf(base) + base.length).split('/')[0]!
        for (const id of tips(value)) add(library, id)
    }
    if (pointers.length) {
        if (store instanceof IdbStorage) await store.readBatch(pointers, collect)
        else for (const [i, name] of pointers.entries()) collect(await store.get(name), i)
    }
    if (!refs.size) return
    const marker = 'v3/' + root.scope + '/previousEdits'
    const snapshot = Vault.id(new TextEncoder().encode(JSON.stringify(
        [...refs.keys()].sort().map(scope => [scope, [...refs.get(scope)!].sort()]))))
    const prior = await store.get(marker)
    if (prior) {
        const [anchor, verified] = decode(root.log.open_local('previousEdits', prior))
        if (snapshot === verified && root.log.contains(anchor)) return
    }

    // A successfully published v2 editor can retain its last pointer. Those
    // tips already occur in the old relay archive, even for a deferred book.
    for (const [library, ids] of refs) {
        await store.visit(base + library + '/entry/', null, (_, bytes) => {
            ids.delete(decode(bytes).id)
        })
        if (!ids.size) refs.delete(library)
    }
    async function acknowledge() {
        if (!root.anchor || !root.log.contains(root.anchor)) return
        const bytes = new TextEncoder().encode(JSON.stringify([root.anchor, snapshot]))
        await store.set(marker, root.log.seal_local('previousEdits', bytes))
    }
    if (!refs.size) {
        // Closed v2 tabs often retain editor pointers to published work.
        // Avoid scanning their entire journal again on each library open.
        await acknowledge()
        return
    }
    return {
        scopes: refs,
        missing: (stream: Stream) => [...refs.get(stream.scope) ?? []].some(id => !stream.confirmed(id)),
        acknowledge,
    }
}
