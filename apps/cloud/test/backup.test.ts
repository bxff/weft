import { expect, setSystemTime, spyOn, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { cpSync, mkdtempSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { SyncWindow } from '../src/sync-window'
import { RESTORE_LEDGER_KEY, restoreCapture } from '../src/offline-restore-ledger'
import { CloudStore } from '../src/store'
import { revision, seedRevision } from './revision-fixture'
import { HOSTED_STORAGE_RESERVE } from '../src/storage-headroom'

function restoreBackup(archive: string, dir: string): CloudStore {
    mkdirSync(dir)
    cpSync(join(archive, 'weft.db'), join(dir, 'restored.db'))
    cpSync(join(archive, 'files'), join(dir, 'restored.db-files'), { recursive: true })
    return new CloudStore(join(dir, 'restored.db'))
}

test('encrypted backups capture the exact database and prune only through the confirmed publication', () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-backup-'))
    const store = new CloudStore(join(root, 'live.db'))
    const dest = join(root, 'archive')
    try {
        const first = seedRevision(store, 'u', 1)
        const a = store.backup(dest)
        seedRevision(store, 'u', 2, first.id)
        const b = store.backup(dest)
        const c = store.backup(dest)
        const copy = restoreBackup(a, join(root, 'restored'))
        try { expect([...copy.encrypted.export('u')]).toEqual([first]) }
        finally { copy.close() }
        store.pruneBackups(dest, 0, c)
        expect(readdirSync(dest)).toHaveLength(3)
        store.pruneBackups(dest, 10, c)
        expect(readdirSync(dest)).toHaveLength(3)
        store.pruneBackups(dest, 1, b)
        expect(existsSync(a)).toBe(false)
        expect(existsSync(b)).toBe(true)
        expect(existsSync(c)).toBe(true)
    } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('standalone restore verifies the complete archive without restoring old access', () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-restore-'))
    const live = new CloudStore(join(root, 'live.db'))
    try {
        const first = seedRevision(live, 'u', 1)
        const last = seedRevision(live, 'u', 2, first.id)
        const jwt = live.getOrCreateJwtSecret()
        const old = live.mintApiKey('u', 'script')
        const token = live.mintDeviceToken('u', 'tablet')
        const envelope = JSON.stringify(['a'.repeat(128), { recovery: 'b'.repeat(80) }])
        live.encrypted.enroll('u', { root: first.library, anchor: last.id, envelope, before: null })
        const archive = live.backup(join(root, 'snapshots'))
        expect(live.revokeApiKey('u', old.id)).toBe(true)
        expect(live.revokeDeviceToken('u', live.deviceId(token)!)).toBe(true)
        const restore = (name: string) => restoreCapture({ archive, finalDir: join(root, name) })
        const copy = new CloudStore(restore('fresh'))
        try {
            expect(copy.userForDeviceToken(token)).toBeNull()
            expect(copy.userForApiKey(old.key)).toBeNull()
            expect(copy.getOrCreateJwtSecret()).not.toBe(jwt)
            expect(copy.encrypted.access('u')).toEqual({ existing: true })
            expect([...copy.encrypted.export('u')]).toEqual([first, last])
        } finally { copy.close() }
        const damaged = new Database(join(archive, 'weft.db'))
        damaged.run('DELETE FROM encrypted_revisions WHERE seq=2')
        damaged.close()
        expect(() => restore('short')).toThrow('differs from the backup')
        expect(existsSync(join(root, 'short'))).toBe(false)
    } finally { live.close(); rmSync(root, { recursive: true, force: true }) }
})

test('offline rollback keeps the current password only for the same encrypted library profile', () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-rollback-'))
    const path = join(root, 'live.db')
    const live = new CloudStore(path)
    const browser = crypto.randomUUID()
    const old = { password: 'a'.repeat(80), salt: 'a'.repeat(22) + '==', recovery: 'b'.repeat(80) }
    const current = { password: 'p'.repeat(80), salt: 's'.repeat(22) + '==', passkey: 'k'.repeat(80), credential: 'abcd' }
    const box = 'x'.repeat(128)
    const enroll = (user: string, profile: string, methods: object) => {
        const { library: root } = revision(1)
        const envelope = JSON.stringify([profile, { ...methods, [browser]: 'd'.repeat(80), link: 'l'.repeat(92) }])
        live.encrypted.enroll(user, { root, envelope, anchor: live.encrypted.head(user, root),
            before: live.encrypted.access(user).tag ?? null })
    }
    try {
        let archive: string
        try {
            for (const user of ['same', 'changed', 'removed', 'rotated']) {
                seedRevision(live, user, 1)
                enroll(user, box, old)
            }
            archive = live.backup(join(root, 'snapshots'))
            seedRevision(live, 'changed', 2, revision(1).id)
            enroll('changed', box, current)
            enroll('rotated', 'y'.repeat(128), current)
            live['db'].run("DELETE FROM library_access WHERE user_id='removed'")
        } finally { live.close() }
        const finalDir = join(root, 'rollback')
        const command = new URL('../src/restore-backup.ts', import.meta.url).pathname
        const run = (primary: string) => Bun.spawnSync([process.execPath, '--no-env-file', command,
            '--offline', '--no-ledger', '--archive', archive, '--destination', finalDir], { env: { CLOUD_DB: primary } })
        const other = join(root, 'different.db')
        new CloudStore(other).close()
        expect(run(other).stderr.toString()).toContain('backup series')
        // A refreshed Free recovery copy may carry the original series ID and
        // an obsolete password. Even a leftover mount marker must not admit it.
        const recovery = join(root, 'recovery.db')
        cpSync(join(archive, 'weft.db'), recovery)
        mkdirSync(recovery + '-files')
        expect(run(recovery).stderr.toString()).toContain('stopped primary')
        expect(run(join(archive, 'weft.db')).stderr.toString()).toContain('stopped primary')
        expect(existsSync(finalDir)).toBe(false)
        const ok = run(path)
        expect(ok.stderr.toString()).toBe('')
        expect(ok.exitCode).toBe(0)
        const copy = new CloudStore(join(finalDir, 'weft.db'))
        try {
            expect(copy.encrypted.access('same').envelope).toEqual(JSON.stringify([box, old]))
            expect(copy.encrypted.access('changed').envelope).toEqual(JSON.stringify([box, current]))
            expect(copy.encrypted.access('removed')).toEqual({ existing: true })
            expect(copy.encrypted.access('rotated')).toEqual({ existing: true })
            expect([...copy.encrypted.export('changed')]).toEqual([revision(1)])
            copy.backup(join(root, 'next'))
        } finally { copy.close() }
    } finally { rmSync(root, { recursive: true, force: true }) }
})

test('a reused backup mount never rotates out v1 or unrelated archives', () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-backup-upgrade-'))
    const store = new CloudStore(join(root, 'live.db'))
    const dest = join(root, 'archive')
    try {
        const old = join(dest, '2020-01-01T00-00-00-000Z-000000')
        mkdirSync(join(old, 'files'), { recursive: true })
        const db = new Database(join(old, 'weft.db'))
        db.run('CREATE TABLE device_tokens (inventory_revision TEXT)')
        db.close()
        fs.writeFileSync(join(old, 'encrypted.sha256'), 'dual preview')
        const entries = () => readdirSync(old).sort().map(name =>
            name === 'files' ? readdirSync(join(old, name)) : fs.readFileSync(join(old, name)))
        const before = entries()
        const a = store.backup(dest)
        const b = store.backup(dest)
        store.pruneBackups(dest, 1, b)
        expect(readdirSync(dest).sort()).toEqual([basename(old), basename(b)])
        expect(existsSync(a)).toBe(false)
        expect(entries()).toEqual(before)
    } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('Free rotation waits for current proof and restores the original history behind the tablet', () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-archive-'))
    const store = new CloudStore(join(root, 'live.db'))
    const dest = join(root, 'backups')
    try {
        store['db'].run('INSERT INTO config VALUES (?,?)', [RESTORE_LEDGER_KEY, crypto.randomUUID()])
        const directory = 'ab'.repeat(16)
        let device = store.deviceId(store.mintDeviceToken('u', 'tablet'))!
        const row = revision(9), head = row.id
        store.encrypted.append('u', { ...row, library: directory, branch: directory }, () => null)
        const base = store.usageTotal('u')
        const first = seedRevision(store, 'u', 1)
        const old = store.backup(dest), copy = join(root, 'independent.db')
        const last = seedRevision(store, 'u', 2, first.id)
        const scope = first.library, count = store.usageTotal('u')
        cpSync(join(old, 'weft.db'), copy)
        const connect = (live: CloudStore) => {
            live.mount(copy)
            const window = new SyncWindow(live['db'], live.encrypted, live.recovery, { WEFT_FREE_SYNC_WINDOW_ACCOUNTS: 'u' }, true)
            return (body: object, limit = count) => window.handle('u', device, directory, { head, ...body },
                limit, n => live.usageTotal('u') + n > limit ? new Response(null, { status: 507 }) : null)
        }
        const items = [[scope, first.id, 'aa'.repeat(16), Date.now() - 51 * 86_400_000, 'seen']]
        const prove = (send: ReturnType<typeof connect>, survey = items) => {
            const nonce = send({ items: survey }).checks![0]![1]
            const hash = new Bun.CryptoHasher('sha256').update(nonce)
            for (const packet of [first, last].sort((a, b) => a.id.localeCompare(b.id)))
                hash.update(Buffer.from(packet.id, 'hex')).update(packet.bytes)
            return () => send({ confirm: [nonce, hash.digest('hex')] })
        }
        const send = connect(store)
        expect(send({ items }).checks).toEqual([])
        const recent = store.backup(dest)
        const hashFile = join(recent, 'encrypted.sha256')
        const valid = fs.readFileSync(hashFile)
        fs.writeFileSync(hashFile, '0'.repeat(64))
        expect(() => store.refreshRecovery(recent)).toThrow('differs from the backup')
        expect(store.recovery!.log.read('u', scope, first.id)).toEqual(first)
        expect(send({ items }).checks).toEqual([])
        fs.writeFileSync(hashFile, valid)
        store.refreshRecovery(recent)
        const stale = prove(send)
        store.encrypted.stage('u', scope, row.id, row.bytes, () => null)
        expect(stale).toThrow()
        expect(store.usageTotal('u')).toBe(count)
        store.encrypted.expireUploads('u')
        prove(send)()
        expect(store.usageTotal('u')).toBe(base)
        expect(store.encrypted.read('u', scope, last.id)).toBeNull()
        expect([...store.encrypted.export('u', store.recovery)].filter(r => r.library === scope)).toEqual([first, last])
        const saved = store.backup(dest)
        // An older verified archive cannot replace a copy that holds more ink.
        expect(() => store.refreshRecovery(old)).toThrow('Recovery mismatch')
        store.refreshRecovery(saved)
        store.pruneBackups(dest, 1, saved)
        const restored = restoreBackup(saved, join(root, 'restored'))
        try {
            expect(() => restored.mount()).toThrow('Missing recovery')
            device = restored.deviceId(restored.mintDeviceToken('u', 'reconnected'))!
            const resume = connect(restored)
            resume({ request: scope })
            resume({ items }, count - 1)
            expect(restored.usageTotal('u')).toBe(base)
            resume({ items })
            expect(restored.encrypted.blocked('u', scope)).toBe(true)
            expect(restored.encrypted.blocked('u', scope, device)).toBe(false)
            prove(resume)()
            expect(restored.encrypted.blocked('u', scope)).toBe(false)
            expect(restored.encrypted.read('u', scope, last.id)).toEqual(last)
            const opened = Date.now() + 5 * 60_000
            setSystemTime(opened)
            // No click, restore, or automatic poll resets the 50 days.
            const pending = prove(resume)
            resume({ open: [scope, first.id, last.id] })
            expect(pending).toThrow()
            setSystemTime(opened + 50 * 86_400_000 - 1)
            expect(resume({ items }).checks).toHaveLength(0)
            setSystemTime(opened + 50 * 86_400_000)
            expect(resume({ items }).checks).toHaveLength(1)

            prove(resume)()
            const holder = device
            // A second directory registered the same book at a later live pin.
            const alias = 'cd'.repeat(16)
            restored.encrypted.append('u', { ...row, library: alias, branch: alias }, () => null)
            device = restored.deviceId(restored.mintDeviceToken('u', 'replacement'))!
            const window = new SyncWindow(restored['db'], restored.encrypted, restored.recovery, { WEFT_FREE_SYNC_WINDOW_ACCOUNTS: 'u' }, true)
            const viaAlias = (body: object) => window.handle('u', device, alias, { head, ...body }, count * 2, () => null)
            const survey = (pin = last.id) => [[scope, pin, 'bb'.repeat(16), 0, 'seen']]
            viaAlias({ request: scope, scopes: [scope] })
            expect(viaAlias({ items: survey() }).status).toEqual([[scope, 'requested']])
            restored.revokeDeviceToken('u', holder)
            expect(viaAlias({ items: survey(head) }).status).toEqual([[scope, 'requested']])
            expect(viaAlias({ items: survey() }).status).toEqual([[scope, 'upload']])
            expect(prove(viaAlias, survey())().status).toEqual([])
            expect(restored.encrypted.read('u', scope, first.id)).toEqual(first)
            expect(restored['db'].query('SELECT root,anchor FROM sync_window').get()).toEqual({ root: directory, anchor: first.id })
        } finally { setSystemTime(); restored.close() }
        fs.renameSync(copy, copy + '.old')
        expect(() => store.backup(dest)).toThrow('Recovery mount changed')
    } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('Free requests wait for refused edits and start at most one batch until proof or timeout', () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-queue-'))
    const store = new CloudStore(join(root, 'live.db'))
    const now = Date.now(), day = 86_400_000
    setSystemTime(now)
    try {
        store['db'].run('INSERT INTO config VALUES (?,?)', [RESTORE_LEDGER_KEY, crypto.randomUUID()])
        const device = store.deviceId(store.mintDeviceToken('u', 'tablet'))!
        const rows = Array.from({ length: 13 }, (_, n) => {
            const library = n.toString(16).padStart(32, '0')
            const packet = { ...revision(n), library, branch: library }
            store.encrypted.append('u', packet, () => null)
            return packet
        })
        const directory = rows[0]!, alias = rows[1]!, current = rows[2]!, warm = rows[3]!, old = rows.slice(4)
        const copy = join(root, 'independent.db')
        cpSync(join(store.backup(join(root, 'archive')), 'weft.db'), copy)
        store.mount(copy)
        const window = new SyncWindow(store['db'], store.encrypted, store.recovery, { WEFT_FREE_SYNC_WINDOW_ACCOUNTS: 'u' }, true)
        let limit = store.usageTotal('u')
        const admit = (bytes: number, scope: string) => {
            if (store.usageTotal('u') + bytes <= limit) return null
            window.refused('u', scope, bytes)
            return new Response(null, { status: 507 })
        }
        const send = (body: object, dir = directory) => window.handle('u', device, dir.library,
            { head: dir.id, ...body }, limit, admit)
        const items = rows.slice(2).map(({ library, id }, i) => [library, id, 'aa'.repeat(16),
            now - (i < 2 ? i : 51) * day, 'seen'])
        const confirm = ([scope, nonce]: string[]) => {
            const row = rows.find(x => x.library === scope)!
            const digest = new Bun.CryptoHasher('sha256').update(nonce!).update(Buffer.from(row.id, 'hex')).update(row.bytes)
            send({ confirm: [nonce, digest.digest('hex')] })
        }
        for (let i = 0; i < 2; i++) send({ items }).checks!.forEach(confirm)
        const request = old[0]!.library
        const owner = (scope: string) => window.handle('u', undefined, directory.library,
            { head: directory.id, scopes: [scope] }, limit, admit, true)
        expect(owner(request)).toMatchObject({ holders: { [request]: device } })
        expect(send({ scopes: [request] })).not.toHaveProperty('holders')
        expect(() => send({ request }, alias)).toThrow()
        send({ request, scopes: [request] }, alias)
        for (const row of old) send({ request: row.library })
        expect(owner(request)).toHaveProperty('holders', {})
        expect(send({}).status).toHaveLength(9)
        expect(send({ scopes: [request] }).status).toEqual([[request, 'requested']])
        expect(send({ scopes: [current.library] }).status).toEqual([])
        expect(() => send({ open: [current.library, warm.id, current.id] })).toThrow()
        limit = store.usageTotal('u')
        // A background retry against the older notebook cannot displace a
        // more recent copy. A later native open on that tablet can.
        const stale = () => store.encrypted.append('u', { ...revision(98, warm.id),
            library: warm.library, branch: warm.library }, admit)
        expect(stale()).toBeInstanceOf(Response)
        expect(send({ items }).checks).toEqual([])
        setSystemTime(now + 100)
        const fresh = [warm.library, warm.id, 'aa'.repeat(16), Date.now(), 'open']
        const challenged = send({ items: [fresh, items[0]] }).checks!
        expect(challenged.map(([id]) => id)).toEqual([current.library])
        // A real foreground visit cancels that outstanding challenge.
        setSystemTime(now + 200)
        send({ open: [current.library, current.id, current.id] })
        expect(() => confirm(challenged[0]!)).toThrow()
        expect(send({ items: [fresh, items[0]] }).checks).toEqual([])
        const write = () => store.encrypted.append('u', { ...revision(99, current.id),
            library: current.library, branch: current.library }, admit)
        expect(write()).toBeInstanceOf(Response)
        setSystemTime(now + 1000)
        const pressure = send({ items })
        expect(pressure.checks!.map(([scope]) => scope)).toEqual([warm.library])
        confirm(pressure.checks![0]!)
        const uploads = () => send({ items }).status!.filter(([, state]) => state === 'upload').length
        expect(uploads()).toBe(0)
        expect(write()).toHaveProperty('id')
        limit *= 10
        expect(uploads()).toBe(8)
        expect(uploads()).toBe(8)
        setSystemTime(now + 31_000)
        expect(uploads()).toBe(9)
    } finally { setSystemTime(); store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('a damaged cover is omitted only from the backup, preserving both owners’ histories', () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-cover-'))
    const live = new CloudStore(join(root, 'live.db'))
    try {
        const a = seedRevision(live, 'a', 1), b = seedRevision(live, 'b', 2)
        const cover = revision(3)
        for (const [owner, book] of [['a', a], ['b', b]] as const) {
            live['db'].run('INSERT INTO encrypted_covers VALUES (?,?,?,?,?)',
                [owner, Buffer.from(book.library, 'hex'), book.id, cover.id, cover.bytes])
        }
        live['db'].run("UPDATE encrypted_covers SET bytes=zeroblob(length(bytes)) WHERE user_id='a'")
        const liveCover = () => live['db'].query("SELECT * FROM encrypted_covers WHERE user_id='a'").get()
        const damagedCover = liveCover()
        expect(damagedCover).not.toBeNull()
        const archive = live.backup(join(root, 'archive'))
        // Only a subsequent preview read evicts the damaged live row.
        expect(liveCover()).toEqual(damagedCover)
        expect(live.encrypted.cover('a', a.library, null)).toBeNull()
        expect(liveCover()).toBeNull()
        const copy = new CloudStore(restoreCapture({ archive, finalDir: join(root, 'restored') }))
        try {
            expect([...copy.encrypted.export('a')]).toEqual([a])
            expect([...copy.encrypted.export('b')]).toEqual([b])
            expect(copy.encrypted.cover('a', a.library, null)).toBeNull()
            expect(copy.encrypted.cover('b', b.library, null)).toMatchObject({ id: cover.id, tip: b.id })
        } finally { copy.close() }
        const damaged = new Database(join(archive, 'weft.db'))
        damaged.run('UPDATE encrypted_covers SET bytes=zeroblob(length(bytes))')
        damaged.close()
        expect(() => restoreCapture({ archive, finalDir: join(root, 'damaged') })).toThrow('integrity check')
    } finally { live.close(); rmSync(root, { recursive: true, force: true }) }
})

test('corrupt packets cannot be published as a valid backup', () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-invalid-'))
    const store = new CloudStore(join(root, 'live.db'))
    const dest = join(root, 'archive')
    try {
        seedRevision(store, 'u', 1)
        const previous = store.backup(dest)
        store['db'].run('UPDATE encrypted_revisions SET bytes=zeroblob(length(bytes))')
        expect(() => store.backup(dest)).toThrow('integrity check')
        expect(readdirSync(dest)).toEqual([basename(previous)])
    } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})

test('backup pressure preserves the previous archive before and during staging', () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-backup-headroom-'))
    const live = new CloudStore(join(root, 'live.db'))
    const dest = join(root, 'archive')
    const raw = fs.statfsSync(root, { bigint: true })
    const bytes = BigInt(HOSTED_STORAGE_RESERVE)
    let pressure: 'none' | 'preflight' | 'copy' = 'none'
    let spaceForDatabaseOnly = bytes
    const stat = spyOn(fs, 'statfsSync').mockImplementation(((path) => {
        const target = String(path)
        const available = pressure === 'preflight' && target === dest ? spaceForDatabaseOnly
            : pressure === 'copy' && target.includes('.incomplete-') ? bytes + 32n : bytes * 2n
        return { ...raw, bsize: 1n, bavail: available }
    }) as typeof fs.statfsSync)
    try {
        live.setStorageHeadroom(HOSTED_STORAGE_RESERVE)
        const saved = seedRevision(live, 'u', 1)
        const previous = live.backup(dest)
        const pages = live['db'].query<{ page_count: number }, []>('PRAGMA page_count').get()!.page_count
        const pageSize = live['db'].query<{ page_size: number }, []>('PRAGMA page_size').get()!.page_size
        spaceForDatabaseOnly = bytes + BigInt(pages) * BigInt(pageSize)
        for (const mode of ['preflight', 'copy'] as const) {
            pressure = mode
            expect(() => live.backup(dest)).toThrow('Not enough free space')
            expect(readdirSync(dest)).toEqual([basename(previous)])
        }
        const restored = restoreBackup(previous, join(root, 'restored'))
        try { expect([...restored.encrypted.export('u')]).toEqual([saved]) }
        finally { restored.close() }
    } finally {
        stat.mockRestore()
        live.close()
        rmSync(root, { recursive: true, force: true })
    }
})

test('two stores publishing in the same millisecond keep distinct completed archives', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-backup-collision-'))
    setSystemTime(new Date('2026-11-20T00:00:00.000Z'))
    try {
        const first = new CloudStore(join(dir, 'first.db'))
        const second = new CloudStore(join(dir, 'second.db'))
        const dest = join(dir, 'archives')
        const a = first.backup(dest)
        const b = second.backup(dest)
        expect(a).not.toBe(b)
        expect(readdirSync(dest).sort()).toEqual([basename(a), basename(b)])
        second.pruneBackups(dest, 1, b)
        expect(readdirSync(dest).sort()).toEqual([basename(a), basename(b)])
        first.close()
        const reopened = new CloudStore(join(dir, 'first.db'))
        const c = reopened.backup(dest)
        reopened.pruneBackups(dest, 1, c)
        expect(readdirSync(dest).sort()).toEqual([basename(b), basename(c)])
        reopened.close()
        second.close()
    } finally {
        setSystemTime()
        rmSync(dir, { recursive: true, force: true })
    }
})

test('rotation preserves the last confirmed archive when a newer publication fails', () => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-backup-rotation-'))
    const dest = join(dir, 'archives')
    setSystemTime(new Date('2026-11-20T00:00:00.000Z'))
    try {
        const earlier = new CloudStore(join(dir, 'earlier.db'))
        const later = new CloudStore(join(dir, 'later.db'))
        const saved = seedRevision(earlier, 'u', 1)
        const good = earlier.backup(dest)
        const sync = fs.fsyncSync
        const rename = fs.renameSync
        let published = false
        const renamed = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            rename(from, to)
            if (String(from).includes('.incomplete-')) published = true
        })
        const syncing = spyOn(fs, 'fsyncSync').mockImplementation(fd => {
            if (published) {
                // The earlier rotator resumes while the newer rename is visible.
                earlier.pruneBackups(dest, 1, good)
                throw new Error('Injected publication fsync failure')
            }
            sync(fd)
        })
        try {
            expect(() => later.backup(dest)).toThrow('Injected publication fsync failure')
        } finally {
            syncing.mockRestore()
            renamed.mockRestore()
        }
        expect(readdirSync(dest)).toEqual([basename(good)])
        const restored = restoreBackup(good, join(dir, 'restored'))
        try { expect([...restored.encrypted.export('u')]).toEqual([saved]) }
        finally { restored.close() }
        earlier.close()
        later.close()
    } finally {
        setSystemTime()
        rmSync(dir, { recursive: true, force: true })
    }
})

test('a refused registration leaves room for a valid cold proof and its retry', () => {
    const store = new CloudStore(), copy = new CloudStore()
    const log = store.encrypted
    try {
        const device = 'tablet', user = 'u'
        const dir = revision(1, 'new', 8000)
        const cold = { ...revision(2, 'new', 20000), library: 'c'.repeat(32), branch: 'c'.repeat(32) }
        const book = { ...revision(3, 'new', 16000), library: 'b'.repeat(32), branch: 'b'.repeat(32) }
        const next = revision(4, dir.id, 8000)
        for (const db of [store, copy]) for (const row of [dir, cold])
            db.encrypted.append(user, row, () => null)
        const window = new SyncWindow(store['db'], log, { log: copy.encrypted, path: '', verify() {}, close() {} },
            { WEFT_FREE_SYNC_WINDOW_ACCOUNTS: user }, true)
        const before = store.usageTotal(user), limit = before + 20000
        const admit = (growth: number, scope: string) => {
            if (store.usageTotal(user) + growth <= limit) return null
            window.refused(user, scope, growth + store.usageTotal(user) - before)
            return new Response(null, { status: 507 })
        }
        const guard = dir.library + '/' + dir.id
        const send = (body: object) => window.handle(user, device, dir.library, { head: dir.id, ...body }, limit, admit)
        const items = [[cold.library, cold.id, 'a'.repeat(32), Date.now() - 20 * 86400000, 'seen']]
        expect(send({ items }).checks).toEqual([])
        const rows = [book, next].map(r => [r.library, r.branch, r.parent, r.id, ''])
        for (const r of [book, next])
            expect(log.stage(user, r.library, r.id, r.bytes, admit, device, guard)).toEqual({ id: r.id })
        const publish = () => log.commit(user, rows, admit, false, device, undefined, guard)
        expect(publish).toThrow()
        expect(store.usageTotal(user)).toBe(before)
        const nonce = send({ items }).checks![0]![1]
        const proof = new Bun.CryptoHasher('sha256').update(nonce).update(Buffer.from(cold.id, 'hex')).update(cold.bytes)
        expect(send({ confirm: [nonce, proof.digest('hex')] }).status).toEqual([[cold.library, 'tablet']])
        expect(publish()).toEqual([book.id, next.id])
        expect(store.usageTotal(user)).toBe(before - (20000 + 512) + (24000 + 1024))
    } finally { store.close(); copy.close() }
})

test('pending large imports cannot crowd out an import within quota', () => {
    const store = new CloudStore(), log = store.encrypted
    try {
        let limit = 280 << 20
        const admit = (growth: number) => store.usageTotal('u') + growth > limit ? new Response(null, { status: 507 }) : null
        const upload = (scope: string, mb: number) => {
            const rows = []
            let parent = 'new'
            for (let i = 1; mb > 0; i++, mb -= 24) {
                const row = revision(i, parent, Math.min(mb, 24) << 20)
                expect(log.stage('u', scope, row.id, row.bytes, admit)).toEqual({ id: row.id })
                rows.push([scope, scope, parent, row.id, ''])
                parent = row.id
            }
            return () => log.commit('u', rows, admit)
        }
        // A full photo notebook fits the plan. A competing write consumes
        // the available space between staging and publication.
        const commit = upload('a'.repeat(32), 272)
        limit = 80 << 20
        expect(commit).toThrow()
        const scope = 'b'.repeat(32)
        upload(scope, 72)
        const last = revision(4, 'new', 12 << 20)
        expect(log.stage('u', scope, last.id, last.bytes, admit)).toHaveProperty('status', 507)
        expect(store['db'].query('SELECT 1 FROM temp.uploads WHERE released=0').get()).toBeNull()
        expect(store.usageTotal('u')).toBe(0)
        expect(upload('c'.repeat(32), 32)()).toHaveLength(2)
        expect(store.usageTotal('u')).toBe((32 << 20) + 2 * 512)
    } finally { store.close() }
}, 20_000)

test('a deferred first upload belongs to its original tablet, including pre-upgrade surveys', () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-deferred-'))
    const store = new CloudStore(join(root, 'live.db'))
    try {
        const db = store['db']
        db.run('INSERT INTO config VALUES (?,?)', [RESTORE_LEDGER_KEY, crypto.randomUUID()])
        const tablet = store.deviceId(store.mintDeviceToken('u', 'tablet'))!
        const other = store.deviceId(store.mintDeviceToken('u', 'other'))!
        const directory = seedRevision(store, 'u', 12)
        const copy = join(root, 'independent.db')
        cpSync(join(store.backup(join(root, 'archive')), 'weft.db'), copy)
        store.mount(copy)
        const window = new SyncWindow(db, store.encrypted, store.recovery, { WEFT_FREE_SYNC_WINDOW_ACCOUNTS: 'u' }, true)
        const scope = 'ab'.repeat(16), anchor = 'cd'.repeat(32), replica = 'ef'.repeat(16)
        const call = (device: string | undefined, input: object, owner = false) => window.handle('u', device,
            directory.library, { head: directory.id, ...input }, 1024 ** 3, () => null, owner)
        const survey = (device: string, writer = replica, pin = anchor, action = 'seen') =>
            call(device, { items: [[scope, pin, writer, Date.now() - 51 * 86_400_000, action]] })
        const read = () => call(undefined, { scopes: [scope] }, true)
        expect(survey(tablet, replica, anchor, 'defer')).not.toHaveProperty('holders')
        expect(call(undefined, { scopes: [scope] })).not.toHaveProperty('holders')
        expect(read()).toMatchObject({ status: [[scope, 'tablet']], holders: { [scope]: tablet } })
        expect(call(undefined, { scopes: [] }, true)).toHaveProperty('holders', {})
        db.run('UPDATE sync_window SET device=NULL WHERE user_id=?', ['u'])
        survey(other, 'bb'.repeat(16))
        survey(other, replica, 'ee'.repeat(32))
        expect(read()).toHaveProperty('holders', {})
        survey(tablet)
        survey(other, 'bb'.repeat(16))
        expect(read()).toMatchObject({ holders: { [scope]: tablet } })
        call(undefined, { request: scope })
        expect(read()).toMatchObject({ status: [[scope, 'requested']] })
        expect(read()).toHaveProperty('holders', {})
        expect(survey(other, 'bb'.repeat(16))).toMatchObject({ status: [[scope, 'requested']] })
        expect(survey(tablet)).toMatchObject({ status: [[scope, 'upload']] })
    } finally { store.close(); rmSync(root, { recursive: true, force: true }) }
})
