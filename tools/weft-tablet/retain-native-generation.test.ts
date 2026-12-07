import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RmDocument, crdtId, lww, uuidToBytesLE } from '../../packages/rm-format/src'
import { verifyNativeCapture } from '../../apps/cli/src/native-capture'

const binary = process.env.WEFT_RMSYNCD ?? join(import.meta.dir, '../../device/target/release/rmsyncd')
const testDaemon = process.env.WEFT_RMSYNCD !== undefined || existsSync(binary) ? test : test.skip
const script = join(import.meta.dir, 'retain-native-generation.ts')
const doc = '11111111-1111-4111-a111-111111111111'
const imagePage = '22222222-2222-4222-a222-222222222222'
const removedPage = '33333333-3333-4333-a333-333333333333'
const generation = '44444444-4444-4444-a444-444444444444'
const localAsset = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64')
const incomingAsset = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC', 'base64')
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

function picturedPage() {
    const author = crypto.randomUUID()
    const image = crypto.randomUUID()
    const scene = RmDocument.empty(author)
    scene.blocks.push({
        type: 'sceneImageInfo', extraData: new Uint8Array(), version: { min: 1, current: 1 },
        images: [{ uuid: image, filename: lww(crdtId(1, 11), 'photo.png'), flags: lww(crdtId(1, 12), Uint8Array.of(17, 0)) }],
    })
    scene.appendImage({
        kind: 'image', uuid: lww(crdtId(1, 12), uuidToBytesLE(image)), timestamp: crdtId(0, 0),
        vertices: [0, 0, 0, 0, 10, 0, 1, 0, 10, 10, 1, 1], indices: [0, 1, 2], filename: null,
    }, { authorUuid: author })
    return scene.serialize()
}

testDaemon('archives a sealed generation, retries by capture ID, and holds unsupported changes', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'weft-retain-generation-')))
    const live = join(root, 'live')
    mkdirSync(live, { mode: 0o700 })
    const livePage = join(live, 'original.rm')
    const native = RmDocument.empty(crypto.randomUUID()).serialize()
    const imageBytes = picturedPage()
    writeFileSync(livePage, native, { mode: 0o600 })
    try {
        for (const withSidecar of [false, true]) {
            const workspace = join(root, withSidecar ? 'with-sidecar' : 'complete')
            const state = (name: string) => join(workspace, name)
            mkdirSync(workspace, { mode: 0o700 })
            for (const name of ['before', 'local', 'incoming', 'inbox', 'spool', 'journal']) mkdirSync(state(name), { mode: 0o700 })
            for (const name of ['before', 'local', 'incoming']) {
                const directory = join(state(name), doc)
                mkdirSync(directory, { mode: 0o700 })
                mkdirSync(join(directory, imagePage), { mode: 0o700 })
                writeFileSync(join(directory, `${imagePage}.rm`), imageBytes, { mode: 0o600 })
                writeFileSync(join(directory, imagePage, 'photo.png'), name === 'incoming' ? incomingAsset : localAsset, { mode: 0o600 })
                if (name !== 'incoming') writeFileSync(join(directory, `${removedPage}.rm`), native, { mode: 0o600 })
            }
            if (withSidecar) writeFileSync(join(state('incoming'), `${doc}.content`), '{}', { mode: 0o600 })
            const command = (liveStore: string) => [process.execPath, '--no-env-file', script,
                '--workspace', workspace, '--generation', generation, '--live-store', liveStore, '--rmsyncd', binary]
            const overlap = Bun.spawnSync(command(state('local')))
            expect(overlap.exitCode).toBe(1)
            expect(readdirSync(state('journal'))).toEqual([])
            let prepared: { name: string; inode: number } | undefined
            if (!withSidecar) {
                const interrupted = Bun.spawn(command(live), { stdout: 'ignore', stderr: 'inherit' })
                try {
                    const deadline = performance.now() + 3_000
                    while (!readdirSync(state('journal')).some(name => name.endsWith('.receipt')) &&
                        interrupted.exitCode === null && performance.now() < deadline) await Bun.sleep(10)
                    expect(readdirSync(state('journal')).some(name => name.endsWith('.receipt'))).toBe(true)
                    const name = readdirSync(state('inbox')).find(name => name.startsWith('ready-'))!
                    prepared = { name, inode: statSync(join(state('inbox'), name)).ino }
                } finally {
                    interrupted.kill('SIGKILL')
                    await interrupted.exited
                }
            }
            const watcher = Bun.spawn([binary, '--watch-native-captures', state('inbox'),
                '--capture-spool', state('spool'), '--xochitl-dir', live], { stdout: 'ignore', stderr: 'inherit' })
            try {
                const expected = withSidecar
                    ? { status: 'held', reason: 'Unhandled changes', paths: [`${doc}.content`], verified: 2 }
                    : { status: 'verified', verified: 2 }
                const run = Bun.spawnSync(command(live))
                expect(run.exitCode, run.stdout.toString()).toBe(withSidecar ? 1 : 0)
                expect(JSON.parse(run.stdout.toString())).toEqual(expected)
                const journal = readFileSync(join(state('journal'), 'plan.json'))
                const archives = readdirSync(state('spool')).sort().map(name => join(state('spool'), name))
                const inodes = archives.map(path => statSync(path).ino)
                const captures = archives.map(path => verifyNativeCapture(path))
                expect(captures.map(capture => capture.page).sort()).toEqual([imagePage, removedPage])
                expect(captures.find(capture => capture.page === removedPage)?.incoming.pageSha256).toBeNull()
                const image = captures.find(capture => capture.page === imagePage)!
                expect(image.local.images).toEqual([{ name: 'photo.png', sha256: sha256(localAsset) }])
                expect(image.incoming.images).toEqual([{ name: 'photo.png', sha256: sha256(incomingAsset) }])
                if (prepared) expect(statSync(join(state('inbox'), prepared.name.replace('ready-', 'retained-'))).ino).toBe(prepared.inode)
                const retry = Bun.spawnSync(command(live))
                expect(retry.exitCode, retry.stdout.toString()).toBe(withSidecar ? 1 : 0)
                expect(readFileSync(join(state('journal'), 'plan.json'))).toEqual(journal)
                expect(archives.map(path => statSync(path).ino)).toEqual(inodes)
                expect(readFileSync(livePage)).toEqual(Buffer.from(native))
                if (!withSidecar) {
                    writeFileSync(join(state('incoming'), doc, imagePage, 'photo.png'), localAsset)
                    const changed = Bun.spawnSync(command(live))
                    expect(changed.exitCode).toBe(1)
                    expect(JSON.parse(changed.stdout.toString())).toEqual({
                        status: 'held', reason: 'The sealed generation or its plan changed', verified: 0,
                    })
                    expect(readFileSync(join(state('journal'), 'plan.json'))).toEqual(journal)
                    expect(readdirSync(state('spool')).sort().map(name => join(state('spool'), name))).toEqual(archives)
                    expect(archives.map(path => verifyNativeCapture(path))).toEqual(captures)
                }
            } finally {
                watcher.kill()
                await watcher.exited
            }
        }
    } finally { rmSync(root, { recursive: true, force: true }) }
}, 20_000)
