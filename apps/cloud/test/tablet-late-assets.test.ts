import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, type Subprocess } from 'bun'
import { RmDocument, crdtId, lww, uuidToBytesLE } from '@weft/rm-format'
import { startCloud } from '../src/server'

const ROOT = join(import.meta.dir, '../../..')
const DAEMON = process.env.WEFT_RMSYNCD ?? join(ROOT, 'device/target/release/rmsyncd')
const hasDaemon = existsSync(DAEMON)
if (!hasDaemon) console.warn(`tablet-late-assets: SKIPPED — rmsyncd not built (${DAEMON})`)

const DOC = 'a1111111-1111-4111-a111-111111111111'
const PAGE = 'a2222222-2222-4222-a222-222222222222'
const AUTHOR = 'f73f497f-0000-4000-a000-000000000000'
const ASSETS = ['a3333333-3333-4333-a333-333333333333', 'a4444444-4444-4444-a444-444444444444']
const auth = { authorization: 'Bearer dev:late-tablet-assets' }

async function until(check: () => boolean | Promise<boolean>) {
    const end = Date.now() + 8_000
    while (Date.now() < end) {
        if (await check()) return
        await Bun.sleep(75)
    }
    throw new Error('did not reach expected state')
}

function spawnDevice(root: string, name: string, origin: string, token: string) {
    const home = join(root, name)
    const dir = join(home, 'xochitl')
    const templates = join(home, 'templates')
    const config = join(home, 'cloud.json')
    mkdirSync(join(dir, DOC), { recursive: true })
    mkdirSync(templates)
    writeFileSync(config, JSON.stringify({ url: origin, token }))
    let child: Subprocess | undefined
    return {
        dir, native: join(dir, DOC, `${PAGE}.rm`),
        asset: (uuid: string) => join(dir, DOC, PAGE, `${uuid}.png`),
        start() {
            // Longer than the assertion timeout: no fallback full sweep can
            // accidentally stand in for the asset wake from a live connection.
            child = spawn([DAEMON, '--no-dbus', '--port', '0', '--xochitl-dir', dir,
                '--templates-dir', templates, '--cloud-config', config], {
                env: { ...process.env, CLOUD_PULL_SECS: '60', WEFT_TABLET_RECOVERY: '0' },
                stdout: 'ignore', stderr: 'ignore',
            })
        },
        async stop() {
            if (!child) return
            child.kill()
            await child.exited
            child = undefined
        },
    }
}

;(hasDaemon ? test : test.skip)('late assets reach a second tablet live and after a missed event without changing ink', async () => {
    const root = mkdtempSync(join(tmpdir(), 'weft-late-assets-'))
    process.env.CLOUD_DEV_USER = '1'
    const cloud = startCloud({ port: 0, db: join(root, 'relay.db') })
    const origin = `http://localhost:${cloud.port}`
    const pair = async () => {
        const r = await fetch(origin + '/api/pair', { method: 'POST', headers: auth, body: '{}' })
        expect(r.ok).toBe(true)
        return (await r.json() as { token: string }).token
    }
    const sourceToken = await pair()
    const a = spawnDevice(root, 'source', origin, sourceToken)
    const b = spawnDevice(root, 'sibling', origin, await pair())
    const page = origin + `/api/documents/${DOC}/pages/${PAGE}`
    const png = readFileSync(join(ROOT, 'fixtures/test-photo.png'))
    const image = RmDocument.empty(AUTHOR)
    image.blocks.push({
        type: 'sceneImageInfo',
        version: { min: 1, current: 1 },
        extraData: new Uint8Array(),
        images: ASSETS.map((uuid, i) => ({
            uuid, filename: lww(crdtId(1, i + 11), `${uuid}.png`),
            flags: lww(crdtId(1, i + 11), new Uint8Array([17, 0])),
        })),
    })
    for (const [i, uuid] of ASSETS.entries()) {
        image.appendImage({
            kind: 'image', uuid: lww(crdtId(1, i + 11), uuidToBytesLE(uuid)), timestamp: crdtId(0, 0),
            vertices: [0, 0, 0, 0, 10, 0, 1, 0, 10, 10, 1, 1], indices: [0, 1, 2], filename: null,
        }, { authorUuid: AUTHOR })
    }
    try {
        writeFileSync(join(a.dir, `${DOC}.metadata`), JSON.stringify({
            visibleName: 'Synthetic image notebook', parent: '', type: 'DocumentType', lastModified: '1750000000000',
        }))
        writeFileSync(join(a.dir, `${DOC}.content`), JSON.stringify({
            fileType: 'notebook', formatVersion: 2, cPages: { pages: [{ id: PAGE }] },
        }))
        writeFileSync(a.native, image.serialize())
        a.start()
        await until(async () => (await fetch(page + '/rm', { headers: auth })).ok)
        await a.stop()
        b.start()
        await until(() => existsSync(b.native) && existsSync(join(b.dir, `${DOC}.metadata`)))
        const native = readFileSync(b.native)
        expect(RmDocument.parse(native).blocks.filter(block => block.type === 'sceneImageItem')).toHaveLength(2)
        const upload = async (uuid: string) => {
            const response = await fetch(page + `/assets/${uuid}.png`, {
                method: 'PUT', headers: { 'x-device-token': sourceToken }, body: png as unknown as BodyInit,
            })
            expect(response.ok).toBe(true)
        }
        const [live, missed] = ASSETS as [string, string]
        expect(existsSync(b.asset(live))).toBe(false)
        await upload(live)
        await until(() => existsSync(b.asset(live)))
        expect(readFileSync(b.asset(live))).toEqual(png)
        expect(readFileSync(b.native)).toEqual(native)

        await b.stop()
        await upload(missed)
        expect(existsSync(b.asset(missed))).toBe(false)
        b.start()
        await until(() => existsSync(b.asset(missed)))
        expect(readFileSync(b.asset(missed))).toEqual(png)
        expect(readFileSync(b.native)).toEqual(native)
    } finally {
        await a.stop()
        await b.stop()
        cloud.stop()
        rmSync(root, { force: true, recursive: true })
    }
}, 30_000)
