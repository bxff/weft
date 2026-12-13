import { expect, test } from 'bun:test'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
    rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { verifyNativeCapture } from '../src/native-capture'
import { HEADER_V6, RmDocument, crdtId, lww, uuidToBytesLE } from '../../../packages/rm-format/src'

const binary = process.env.WEFT_RMSYNCD
if (binary && !isAbsolute(binary)) throw Error('Pass an absolute WEFT_RMSYNCD binary path')
const doc = '11111111-1111-4111-a111-111111111111'
const page = '22222222-2222-4222-a222-222222222222'
const captureId = '33333333-3333-4333-a333-333333333333'
const owner = 'aaaaaaaa-0000-4000-a000-000000000001'
const image = 'bbbbbbbb-0000-4000-a000-000000000002'
const filename = image + '.png'
const localPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64')
const incomingPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC', 'base64')
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')

function nativeImage(width: number, name: string | null = filename) {
    const scene = RmDocument.empty(owner)
    if (name !== null) scene.blocks.push({
        type: 'sceneImageInfo', extraData: new Uint8Array(), version: { min: 1, current: 1 },
        images: [{ uuid: image, filename: lww(crdtId(1, 11), name),
            flags: lww(crdtId(1, 12), Uint8Array.of(17, 0)) }],
    })
    const placed = scene.appendImage({
        kind: 'image', uuid: lww(crdtId(1, 12), uuidToBytesLE(image)), timestamp: crdtId(0, 0),
        vertices: [0, 0, 0, 0, width, 0, 1, 0, width, 10, 1, 1],
        indices: [0, 1, 2], filename: null,
    }, { authorUuid: owner })
    return { scene, placed }
}

async function scratch<T>(run: (directory: string) => Promise<T>) {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'weft-archive-check-')))
    try { return await run(directory) }
    finally { rmSync(directory, { recursive: true, force: true }) }
}

function buildArchive(root: string, incomingBytes = nativeImage(11).scene.serialize()) {
    const archive = join(root, 'capture-' + captureId)
    mkdirSync(archive, { mode: 0o700 })
    const branch = (label: string, pageBytes: Uint8Array, asset: Uint8Array) => {
        const pageFile = label + '.rm'
        const assetFile = label + '.png'
        writeFileSync(join(archive, pageFile), pageBytes)
        writeFileSync(join(archive, assetFile), asset)
        return {
            page: { file: pageFile, sha256: sha256(pageBytes) },
            assets: [{ name: filename, file: assetFile, sha256: sha256(asset) }],
        }
    }
    const manifest = {
        version: 1, captureId, doc, page,
        local: branch('local', nativeImage(10).scene.serialize(), localPng),
        incoming: branch('incoming', incomingBytes, incomingPng),
    }
    const manifestPath = join(archive, 'capture.json')
    const save = () => writeFileSync(manifestPath, JSON.stringify(manifest))
    save()
    return { archive, manifest, manifestPath, save }
}

test('verifies exact separate assets with the same native image name', () => scratch(async root => {
    const { archive, manifest, manifestPath } = buildArchive(root)
    const result = verifyNativeCapture(archive)
    expect(result.captureId).toBe(captureId)
    expect(result.manifestSha256).toBe(sha256(readFileSync(manifestPath)))
    expect(result.local).toEqual({
        pageSha256: manifest.local.page.sha256,
        images: [{ name: filename, sha256: sha256(localPng) }],
    })
    expect(result.incoming).toEqual({
        pageSha256: manifest.incoming.page.sha256,
        images: [{ name: filename, sha256: sha256(incomingPng) }],
    })
}))

test('requires both v1 pages and exactly one explicit null page in v2', () => scratch(async root => {
    const { archive, manifest, manifestPath } = buildArchive(root)
    const local = { ...manifest.local, page: null }
    const incoming = { ...manifest.incoming, page: null }
    for (const shape of [
        { ...manifest, local },
        { ...manifest, version: 2 },
        { ...manifest, version: 2, local, incoming },
    ]) {
        writeFileSync(manifestPath, JSON.stringify(shape))
        expect(() => verifyNativeCapture(archive)).toThrow('page presence does not match')
    }
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: 2, local: { assets: local.assets } }))
    expect(() => verifyNativeCapture(archive)).toThrow('Invalid local fields')
}))

test('rejects an omitted live image and never borrows the other branch asset', () => scratch(async root => {
    const { archive, manifest, save } = buildArchive(root)
    manifest.incoming.assets = []
    rmSync(join(archive, 'incoming.png'))
    save()
    expect(() => verifyNativeCapture(archive)).toThrow('incoming image is missing from the archive inventory')
}))

test('rejects an empty referenced image even when its checksum matches', () => scratch(async root => {
    const { archive, manifest, save } = buildArchive(root)
    const empty = new Uint8Array()
    writeFileSync(join(archive, 'incoming.png'), empty)
    manifest.incoming.assets[0]!.sha256 = sha256(empty)
    save()
    expect(() => verifyNativeCapture(archive)).toThrow('incoming image is empty')
}))

test('rejects duplicate manifest fields including escaped spellings', () => scratch(async root => {
    const { archive, manifestPath } = buildArchive(root)
    const manifest = readFileSync(manifestPath, 'utf8').replace('"version":1', '"versi\\u006fn":2,"version":1')
    writeFileSync(manifestPath, manifest)
    expect(() => verifyNativeCapture(archive)).toThrow('Duplicate capture manifest field: version')
}))

test('rejects a missing listed image, a tampered listed image, and an altered page', () => scratch(async root => {
    const { archive } = buildArchive(root)
    const incoming = join(archive, 'incoming.png')
    rmSync(incoming)
    expect(() => verifyNativeCapture(archive)).toThrow('Archive file is absent: incoming.png')
    writeFileSync(incoming, localPng)
    expect(() => verifyNativeCapture(archive)).toThrow('Archive hash mismatch: incoming.png')
    writeFileSync(incoming, incomingPng)
    writeFileSync(join(archive, 'local.rm'), nativeImage(12).scene.serialize())
    expect(() => verifyNativeCapture(archive)).toThrow('Archive hash mismatch: local.rm')
}))

test('refuses every partial final block header even when the page hash matches', () => scratch(async root => {
    const native = nativeImage(11).scene.serialize()
    const { archive, manifest, save } = buildArchive(root, native)
    expect(verifyNativeCapture(archive).incoming.pageSha256).toBe(sha256(native))
    const header = native.subarray(HEADER_V6.length, HEADER_V6.length + 8)
    const originalBlocks = RmDocument.parse(native).blocks

    for (let length = 1; length < header.length; length++) {
        const truncated = Buffer.concat([native, header.subarray(0, length)])
        writeFileSync(join(archive, 'incoming.rm'), truncated)
        manifest.incoming.page.sha256 = sha256(truncated)
        save()
        expect(RmDocument.parse(truncated).blocks).toEqual(originalBlocks)
        expect(() => verifyNativeCapture(archive)).toThrow('Incomplete native block header')
    }
}))

test('requires native decoding, rejects unknown raw blocks and unresolved names', async () => {
    await scratch(async root => {
        const { archive } = buildArchive(root, Buffer.from('not a native page'))
        expect(() => verifyNativeCapture(archive)).toThrow('incoming page is unsupported')
    })
    await scratch(async root => {
        const { scene } = nativeImage(11)
        scene.blocks.push({
            type: 'raw', blockType: 0xef, version: { min: 1, current: 1 },
            extraData: new Uint8Array(), data: Uint8Array.of(1, 2, 3), parseError: null,
        })
        const { archive } = buildArchive(root, scene.serialize())
        expect(() => verifyNativeCapture(archive)).toThrow('unrecognized or unreadable raw block')
    })
    await scratch(async root => {
        const { archive } = buildArchive(root, nativeImage(11, null).scene.serialize())
        expect(() => verifyNativeCapture(archive)).toThrow('unresolved native image name')
    })
    await scratch(async root => {
        const { archive } = buildArchive(root, nativeImage(11, '../' + filename).scene.serialize())
        expect(() => verifyNativeCapture(archive)).toThrow('unresolved native image name')
    })
})

test('a tombstoned image needs no asset reference', () => scratch(async root => {
    const { scene, placed } = nativeImage(11)
    expect(scene.tombstone(placed.itemId)).toBe(true)
    const { archive, manifest, save } = buildArchive(root, scene.serialize())
    manifest.incoming.assets = []
    rmSync(join(archive, 'incoming.png'))
    save()
    expect(verifyNativeCapture(archive).incoming.images).toEqual([])
}))

test('a detached group does not hide a live image requirement', () => scratch(async root => {
    const { scene, placed } = nativeImage(11)
    placed.parentId = crdtId(1, 4000)
    expect([...scene.tree().walk()].some(([, item]) => item.kind === 'image')).toBe(false)
    const { archive, manifest, save } = buildArchive(root, scene.serialize())
    manifest.incoming.assets = []
    save()
    expect(() => verifyNativeCapture(archive)).toThrow('incoming image is missing from the archive inventory')
}))

test('rejects conflicting registry names for the same live image UUID', () => scratch(async root => {
    const { scene } = nativeImage(11)
    const registry = scene.blocks.find(block => block.type === 'sceneImageInfo')!
    registry.images.unshift({ ...registry.images[0]!, filename: lww(crdtId(1, 13), 'other.png') })
    const { archive } = buildArchive(root, scene.serialize())
    expect(() => verifyNativeCapture(archive)).toThrow('unresolved native image name')
}))

test.each([3, 4])('checks the wire version of image registries (%d)', version => scratch(async root => {
    const { scene } = nativeImage(11)
    const registry = scene.blocks.find(block => block.type === 'sceneImageInfo')!
    registry.version = { min: version, current: version }
    const { archive } = buildArchive(root, scene.serialize())
    if (version === 3) expect(verifyNativeCapture(archive).incoming.images).toEqual([{ name: filename, sha256: sha256(incomingPng) }])
    else expect(() => verifyNativeCapture(archive)).toThrow('unsupported native image registry')
}))

test('refuses unsafe paths, per-archive file aliases and symlink and hardlink payloads', () => scratch(async root => {
    const { archive, manifest, save } = buildArchive(root)
    const entry = manifest.incoming.assets[0]!
    entry.file = '../outside.png'
    save()
    expect(() => verifyNativeCapture(archive)).toThrow('payload filename or hash')
    entry.file = 'LOCAL.PNG'
    save()
    expect(() => verifyNativeCapture(archive)).toThrow('Aliased or duplicate payload')
    entry.file = 'incoming.png'
    save()
    const path = join(archive, entry.file)
    const outside = join(root, 'outside.png')
    writeFileSync(outside, incomingPng)
    rmSync(path)
    symlinkSync(outside, path)
    expect(() => verifyNativeCapture(archive)).toThrow()
    rmSync(path)
    linkSync(outside, path)
    expect(() => verifyNativeCapture(archive)).toThrow('Aliased, invalid or oversized')
    rmSync(path)
    writeFileSync(path, incomingPng)
    const alias = join(root, 'alias')
    symlinkSync(archive, alias)
    expect(() => verifyNativeCapture(alias)).toThrow('canonical absolute capture directory')
}))

test('refuses a self-consistent archive that differs from the expected receipt', () => scratch(async root => {
    const { archive, manifest, manifestPath, save } = buildArchive(root)
    const expected = sha256(readFileSync(manifestPath))
    expect(verifyNativeCapture(archive, expected).manifestSha256).toBe(expected)

    writeFileSync(join(archive, manifest.incoming.assets[0]!.file), localPng)
    manifest.incoming.assets[0]!.sha256 = sha256(localPng)
    save()
    expect(verifyNativeCapture(archive).captureId).toBe(captureId)
    expect(() => verifyNativeCapture(archive, expected)).toThrow('does not match the staged capture receipt')
}))

test.skipIf(!binary)('the retired staging command exits before attempting sync', () => {
    const child = Bun.spawnSync([binary!, '--publish-native-branch', 'capture.json'])
    expect(child.exitCode).toBe(2)
    expect(child.stderr.toString()).toContain('retired')
})

test.skipIf(!binary)('verifies staged archives, including an absent page or missing image bytes', async () => {
    for (const mode of ['complete', 'missing image', 'absent page']) {
        await scratch(async root => {
            const live = join(root, 'live')
            const inbox = join(root, 'inbox')
            const spool = join(root, 'spool')
            const local = join(root, 'local')
            const incoming = join(root, 'incoming')
            for (const dir of [live, inbox, spool]) mkdirSync(dir, { mode: 0o700 })
            const writeView = (directory: string, width: number, photo?: Uint8Array) => {
                mkdirSync(join(directory, doc), { recursive: true })
                writeFileSync(join(directory, doc, page + '.rm'), nativeImage(width).scene.serialize())
                if (photo) {
                    mkdirSync(join(directory, doc, page))
                    writeFileSync(join(directory, doc, page, filename), photo)
                }
            }
            writeView(local, 10, localPng)
            if (mode === 'absent page') {
                mkdirSync(join(incoming, doc, page), { recursive: true })
                writeFileSync(join(incoming, doc, page, filename), incomingPng)
            } else {
                writeView(incoming, 11, mode === 'complete' ? incomingPng : undefined)
            }
            const absent = mode === 'absent page' ? ['--capture-absent-side', 'incoming'] : []
            const staged = Bun.spawnSync([binary!, '--stage-native-capture', inbox,
                '--capture-local', local, '--capture-incoming', incoming, '--capture-id', captureId,
                '--capture-doc', doc, '--capture-page', page, '--xochitl-dir', live, ...absent])
            expect(staged.exitCode, staged.stderr.toString()).toBe(0)
            const receipt = JSON.parse(staged.stdout.toString())
            expect(receipt.manifestSha256).toMatch(/^[0-9a-f]{64}$/)
            const watcher = Bun.spawn([binary!, '--watch-native-captures', inbox, '--capture-spool', spool,
                '--xochitl-dir', live], { stdout: 'ignore', stderr: 'pipe' })
            try {
                const retained = join(inbox, 'retained-' + captureId)
                const deadline = Date.now() + 3000
                while (!existsSync(retained) && watcher.exitCode === null && Date.now() < deadline) await Bun.sleep(10)
                expect(existsSync(retained)).toBe(true)
                expect(existsSync(join(inbox, 'ready-' + captureId))).toBe(false)
                const archive = join(spool, 'capture-' + captureId)
                const manifest = JSON.parse(readFileSync(join(archive, 'capture.json'), 'utf8'))
                if (mode === 'missing image') {
                    expect(manifest.incoming.assets).toEqual([])
                    expect(() => verifyNativeCapture(archive, receipt.manifestSha256)).toThrow('incoming image is missing')
                } else {
                    const checked = verifyNativeCapture(archive, receipt.manifestSha256)
                    expect(checked.local.images).toEqual([{ name: filename, sha256: sha256(localPng) }])
                    if (mode === 'absent page') {
                        expect(checked.incoming).toEqual({ pageSha256: null, images: [] })
                        expect(manifest.version).toBe(2)
                        const asset = join(archive, manifest.incoming.assets[0].file)
                        expect(readFileSync(asset)).toEqual(incomingPng)
                        writeFileSync(asset, localPng)
                        expect(() => verifyNativeCapture(archive, receipt.manifestSha256)).toThrow('Archive hash mismatch')
                    } else {
                        expect(checked.incoming.images).toEqual([{ name: filename, sha256: sha256(incomingPng) }])
                    }
                }
            } finally {
                watcher.kill()
                await watcher.exited
            }
        })
    }
})
