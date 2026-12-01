/** Synthetic input only. Each mode runs on a different clean CI runner. */
import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { RmDocument } from '../packages/rm-format/src'
import { encodeSnapshot } from '../packages/sync-engine/src'
import { provisionLedger, recordDeletion, RESTORE_LEDGER_KEY } from '../apps/cloud/src/offline-restore-ledger'
import { startCloud } from '../apps/cloud/src/server'
import { CloudStore } from '../apps/cloud/src/store'

const [phase, root] = process.argv.slice(2)
assert.ok(root, 'Pass an empty scratch directory')
const doc = 'synthetic-notebook', page = 'page-one'
const target = 'synthetic-deleted', peer = 'synthetic-retained'
const deployment = 'restore-drill'
const ledger = join(root, 'external', 'ledger.sqlite')
const tokens = join(root, 'external', 'synthetic-tokens.json')
const snapshot = encodeSnapshot(RmDocument.empty('aaaaaaaa-0000-4000-a000-000000000001').serialize(), { shapes: [] })
const source = new TextEncoder().encode('Synthetic retained source contents')
const asset = Uint8Array.of(1, 3, 5)

if (phase === 'capture') {
    mkdirSync(join(root, 'external'))
    const store = new CloudStore(join(root, 'source.db'))
    try {
        provisionLedger(ledger, deployment)
        store['db'].run('INSERT INTO config (key,value) VALUES (?,?)', [RESTORE_LEDGER_KEY, deployment])
        for (const user of [target, peer]) {
            store.putDocuments(user, JSON.stringify({ documents: [{ id: doc, name: user, pages: [{ id: page }] }] }))
            store.putFile(user, doc, user === peer ? source : Uint8Array.of(2))
            store.putSnapshot(user, doc, page, snapshot)
            store.putAsset(user, doc, page, 'attachment.png', asset)
        }
        writeFileSync(tokens, JSON.stringify([store.mintDeviceToken(target, 'test'), store.mintDeviceToken(peer, 'test')]))
        store.backup(join(root, 'archive'))
        // This intent is newer than the archive. Transport the trusted floor outside it.
        console.log(recordDeletion(ledger, deployment, target))
    } finally { store['db'].close() }
} else if (phase === 'verify') {
    // Observe the CLI output before startup gets a chance to replay missed fences.
    const captures = readdirSync(join(root, 'archive'))
    assert.equal(captures.length, 1)
    const capture = join(root, 'archive', captures[0]!)
    const before = new Database(join(capture, 'weft.db'), { readonly: true })
    const restored = join(root, 'restored', 'relay.db')
    const after = new Database(restored, { readonly: true })
    try {
        assert.equal(before.query('SELECT 1 FROM account_purge_fences WHERE user_id=?').get(target), null)
        assert.ok(after.query('SELECT 1 FROM account_purge_fences WHERE user_id=?').get(target))
        assert.equal(after.query('SELECT 1 FROM account_purge_files WHERE user_id=?').get(target), null)
        assert.ok(before.query('SELECT 1 FROM device_tokens WHERE user_id=?').get(target))
        assert.equal(after.query('SELECT 1 FROM device_tokens WHERE user_id=?').get(target), null)
        for (const [table, folder] of [['files', ''], ['page_snapshots', 'snapshots']] as const) {
            const paths = before.query<{ path: string }, [string]>(`SELECT path FROM ${table} WHERE user_id=?`).all(target)
            assert.equal(paths.length, 1)
            assert.ok(existsSync(join(capture, 'files', folder, basename(paths[0]!.path))))
            assert.equal(existsSync(join(restored + '-files', folder, basename(paths[0]!.path))), false)
            assert.equal(after.query(`SELECT 1 FROM ${table} WHERE user_id=?`).get(target), null)
            assert.ok(after.query(`SELECT 1 FROM ${table} WHERE user_id=?`).get(peer))
        }
    } finally { before.close(); after.close() }
    process.env.HOST = '127.0.0.1'
    const relay = startCloud({ port: 0, db: join(root, 'restored', 'relay.db') })
    try {
        const [revoked, retained] = JSON.parse(readFileSync(tokens, 'utf8')) as string[]
        const documents = (token: string) => fetch('http://127.0.0.1:' + relay.port + '/api/documents', {
            headers: { 'x-device-token': token },
        })
        assert.equal((await documents(revoked!)).status, 401)
        const response = await documents(retained!)
        assert.equal(response.status, 200)
        assert.ok((await response.json()).documents.some((entry: { id: string; name: string }) =>
            entry.id === doc && entry.name === peer))
        assert.ok(relay.store.isAccountFenced(target))
        assert.equal(relay.store.getFile(target, doc), null)
        assert.equal(relay.store.getAsset(target, doc, page, 'attachment.png'), null)
        assert.equal(relay.store.latestSnapshot(target, doc, page), null)
        assert.deepEqual(relay.store.getFile(peer, doc), source)
        assert.deepEqual(relay.store.getAsset(peer, doc, page, 'attachment.png'), asset)
        assert.deepEqual(relay.store.latestSnapshot(peer, doc, page)?.bytes, snapshot)
        console.log('Restored notebook, snapshot, source, and attachment. Deleted user remains fenced.')
    } finally { relay.stop(); relay.store['db'].close() }
} else {
    throw new Error('Expected capture or verify')
}
