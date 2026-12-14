/** Synthetic input only. Each mode runs on a different clean CI runner. */
import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { crdtId, Pen, PenColor, RmDocument } from '../packages/rm-format/src'
import { Action, Changes, init, MemoryStorage, newNotebookKey, Notebook } from '../device/revisions/client'
import { History, Vault, new_catalogue } from '../device/target/revisions/weft_revisions.js'
import { provisionLedger, recordDeletion, RESTORE_LEDGER_KEY } from '../apps/cloud/src/offline-restore-ledger'
import { startCloud } from '../apps/cloud/src/server'
import { CloudStore } from '../apps/cloud/src/store'

const [phase, root] = process.argv.slice(2)
assert.ok(root, 'Pass an empty scratch directory')
const doc = 'aaaaaaaa-0000-4000-a000-000000000001', page = 'aaaaaaaa-0000-4000-a000-000000000002'
const target = 'synthetic-deleted', peer = 'synthetic-retained'
const deployment = 'restore-drill'
const ledger = join(root, 'external', 'ledger.sqlite')
type Account = { library: string; key: string; token: string; api: string; original: string; latest: string }
const tokens = join(root, 'external', 'synthetic-tokens.json')
const source = await Bun.file('fixtures/encrypted-blank-page.pdf').bytes()
const json = (v: unknown) => new TextEncoder().encode(JSON.stringify(v))
const photo = page + '/photo.png'
const asset = await Bun.file('fixtures/test-photo.png').bytes()
await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })

if (phase === 'capture') {
    mkdirSync(join(root, 'external'))
    const store = new CloudStore(join(root, 'source.db'))
    try {
        provisionLedger(ledger, deployment)
        store['db'].run('INSERT INTO config (key,value) VALUES (?,?)', [RESTORE_LEDGER_KEY, deployment])
        const accounts = [target, peer].map((user): Account => {
            const { library, key } = newNotebookKey('http://localhost')
            const history = new History(Vault.from_hex(library, key))
            const save = (parent: string, edits: Changes) => {
                const bytes = history.prepare(library, parent, Action.Edit, '', edits)
                const id = Vault.id(bytes)
                const revision = { library, branch: library, id, parent, bytes }
                assert.deepEqual(store.encrypted.append(user, revision, () => null), { id, head: id })
                history.ingest(library, parent, id, bytes)
                return id
            }
            const [metadata, content] = JSON.parse(new TextDecoder().decode(new_catalogue(json({
                name: user, parent: '', pages: [{ id: page, fileIndex: 0 }], pdfPages: 1, createdTime: 1,
            }))))
            const ink = RmDocument.empty(crypto.randomUUID())
            const blank = ink.serialize()
            const first = new Changes()
            first.put('document', undefined, new TextEncoder().encode(doc))
            first.put('metadata', undefined, json(metadata))
            first.put('content', undefined, json(content))
            first.put('pdf', undefined, source)
            first.put(page + '/ink', undefined, blank)
            const original = save('new', first)
            ink.appendLine({
                kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLACK, timestamp: crdtId(0, 0),
                moveId: null, thicknessScale: 2, startingLength: 0,
                points: [20, 120].map(x => ({ x, y: 80, speed: 0, width: 20, direction: 0, pressure: 128 })),
            }, { authorUuid: crypto.randomUUID() })
            const edit = new Changes()
            edit.put(page + '/ink', blank, ink.serialize())
            edit.put(photo, undefined, asset)
            const latest = save(original, edit)
            history.free()
            return { library, key, original, latest, token: store.mintDeviceToken(user, 'test'),
                api: store.mintApiKey(user, 'test').key }
        })
        writeFileSync(tokens, JSON.stringify(accounts), { mode: 0o600 })
        store.backup(join(root, 'archive'))
        // This intent is newer than the archive. Transport the trusted floor outside it.
        console.log(recordDeletion(ledger, deployment, target))
    } finally { store.close() }
} else if (phase === 'verify') {
    // Observe the CLI output before startup gets a chance to replay missed fences.
    const captures = readdirSync(join(root, 'archive'))
    assert.equal(captures.length, 1)
    const before = new Database(join(root, 'archive', captures[0]!, 'weft.db'), { readonly: true })
    const restored = join(root, 'restored', 'relay.db')
    const after = new Database(restored, { readonly: true })
    try {
        assert.equal(before.query('SELECT 1 FROM account_purge_fences WHERE user_id=?').get(target), null)
        assert.ok(after.query('SELECT 1 FROM account_purge_fences WHERE user_id=?').get(target))
        assert.equal(after.query('SELECT 1 FROM account_purge_files WHERE user_id=?').get(target), null)
        for (const table of ['device_tokens', 'api_keys', 'user_usage', 'encrypted_revisions']) {
            const count = (db: Database, user: string) => db.query<{ n: number }, [string]>(
                `SELECT count(*) AS n FROM ${table} WHERE user_id=?`).get(user)!.n
            const n = table === 'encrypted_revisions' ? 2 : table === 'user_usage' ? 1 : 0
            assert.equal(count(before, target), n)
            assert.equal(count(after, target), 0)
            assert.equal(count(after, peer), n)
        }
    } finally { before.close(); after.close() }
    process.env.HOST = '127.0.0.1'
    process.env.WEFT_PASSWORD = crypto.randomUUID()
    const relay = startCloud({ port: 0, db: restored })
    try {
        const [revoked, retained] = await Bun.file(tokens).json() as [Account, Account]
        const origin = 'http://127.0.0.1:' + relay.port
        const packet = ({ library, token, original }: Account) =>
            fetch(origin + '/api/encrypted/' + library + '/' + original, { headers: { 'x-device-token': token } })
        assert.equal((await packet(revoked)).status, 401)
        assert.equal((await packet(retained)).status, 401)
        assert.equal(relay.store.userForApiKey(retained.api), null)
        const response = await packet({ ...retained, token: relay.store.mintDeviceToken(peer, 'reconnected') })
        assert.equal(response.status, 200)
        assert.equal(Vault.id(await response.bytes()), retained.original)
        assert.ok(relay.store.isAccountFenced(target))
        const { library, key, original, latest } = retained
        const api = relay.store.mintApiKey(peer, 'reconnected').key
        const book = await Notebook.open({ library, key, relay: origin }, async () => api, new MemoryStorage())
        try {
            await book.pull()
            assert.equal(book.head(library), latest)
            assert.equal(JSON.parse(new TextDecoder().decode(await book.read(latest, 'metadata'))).visibleName, peer)
            for (const [id, count] of [[original, 0], [latest, 1]] as const) {
                const ink = RmDocument.parse((await book.read(id, page + '/ink'))!)
                assert.equal(ink.blocks.filter(block => block.type === 'sceneLineItem').length, count)
                assert.deepEqual(await book.read(id, 'pdf'), source)
            }
            assert.equal(await book.read(original, photo), undefined)
            assert.deepEqual(await book.read(latest, photo), asset)
        } finally { book.close() }
        console.log('Decrypted both revisions, source and attachment. Deleted account remains fenced.')
    } finally { relay.stop(); relay.store.close() }
} else {
    throw new Error('Expected capture or verify')
}
