// Verify completeness of an immutable local recovery archive. This only
// checks supported native image references and the captured file hashes.
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync,
    readSync, readdirSync, realpathSync, type BigIntStats } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { bytesToUuidLE, crdtIdKey, readBlocks, type SceneImageItemBlock } from '../../../packages/rm-format/src'

const MAX_MANIFEST = 64 * 1024
export const MAX_PAGE = 32 * 1024 * 1024
const MAX_ASSET = 20 * 1024 * 1024
const manifestFile = 'capture.json'
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const digest = /^[0-9a-f]{64}$/
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
type JsonObject = Record<string, unknown>

type FileEntry = { file: string; sha256: string }
type Asset = FileEntry & { name: string }
type Branch = { page: FileEntry | null; assets: Asset[] }

function fields(value: unknown, keys: string[], label: string): JsonObject {
    if (typeof value !== 'object' || value === null || Array.isArray(value) ||
        Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
        throw Error('Invalid ' + label + ' fields')
    }
    return value as JsonObject
}

function parseManifest(bytes: Uint8Array) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const value: unknown = JSON.parse(text)
    // JSON.parse accepts duplicate fields. The receiver rejects them,
    // including two spellings of the same key using JSON escapes.
    const objects: Set<string>[] = []
    for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/g)) {
        const token = match[0]
        if (token === '{') objects.push(new Set())
        else if (token === '}') objects.pop()
        else if (token.endsWith(':')) {
            const key: string = JSON.parse(token.slice(0, -1))
            const object = objects.at(-1)!
            if (object.has(key)) throw Error('Duplicate capture manifest field: ' + key)
            object.add(key)
        }
    }
    return fields(value, ['version', 'captureId', 'doc', 'page', 'local', 'incoming'], 'capture manifest')
}

function safeName(value: unknown): value is string {
    return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,255}$/.test(value) &&
        value !== '.' && value !== '..'
}

function identifier(value: unknown): value is string {
    return typeof value === 'string' && uuid.test(value)
}

function parseBranch(value: unknown, label: string, files: Set<string>): Branch {
    function entry(row: JsonObject): FileEntry {
        const { file, sha256 } = row
        if (!safeName(file) || typeof sha256 !== 'string' || !digest.test(sha256)) {
            throw Error('Invalid ' + label + ' payload filename or hash')
        }
        const comparison = file.toLowerCase()
        if (files.has(comparison)) throw Error('Aliased or duplicate payload filename: ' + file)
        files.add(comparison)
        return { file, sha256 }
    }
    const branch = fields(value, ['page', 'assets'], label)
    const page = branch.page === null ? null : entry(fields(branch.page, ['file', 'sha256'], label + ' page'))
    if (!Array.isArray(branch.assets)) throw Error('Invalid ' + label + ' image inventory')
    const names = new Set<string>()
    const assets = branch.assets.map(value => {
        const asset = fields(value, ['name', 'file', 'sha256'], label + ' asset')
        if (!safeName(asset.name) || names.has(asset.name.toLowerCase())) {
            throw Error('Invalid or duplicate ' + label + ' native asset name')
        }
        names.add(asset.name.toLowerCase())
        return { name: asset.name, ...entry(asset) }
    })
    return { page, assets }
}

function mountId(fd: number) {
    if (process.platform !== 'linux') return undefined
    const info = readFileSync('/proc/self/fdinfo/' + fd, 'utf8')
    const id = /^mnt_id:\s*(\d+)$/m.exec(info)?.[1]
    if (!id) throw Error('Could not check the archive mount identity')
    return id
}

function sameInode(left: BigIntStats, right: BigIntStats) {
    return left.ino === right.ino && left.dev === right.dev
}

function sameFile(left: BigIntStats, right: BigIntStats) {
    return sameInode(left, right) && left.size === right.size && left.ctimeNs === right.ctimeNs &&
        left.mtimeNs === right.mtimeNs && right.isFile() && right.nlink === 1n
}

export function referencedImages(bytes: Uint8Array, label: string) {
    const referenced = new Set<string>()
    try {
        const registry = new Map<string, string | null>()
        const deleted = new Set<string>()
        const images: SceneImageItemBlock[] = []
        const itemKey = (block: Pick<SceneImageItemBlock, 'parentId' | 'itemId'>) =>
            `${crdtIdKey(block.parentId)}/${crdtIdKey(block.itemId)}`
        for (const block of readBlocks(bytes, { strictFraming: true })) {
            if (block.type === 'raw') throw Error('unrecognized or unreadable raw block')
            if ('itemId' in block && block.deletedLength > 0 && !('__wireType' in block)) {
                deleted.add(itemKey(block))
            }
            if (block.type === 'sceneImageInfo') {
                if (block.version.current > 3 || block.extraData.length) throw Error('unsupported native image registry')
                for (const { uuid, filename } of block.images) {
                    const prior = registry.get(uuid)
                    registry.set(uuid, prior !== undefined && prior !== filename.value ? null : filename.value)
                }
            }
            if (block.type === 'sceneImageItem' && block.deletedLength === 0) images.push(block)
        }
        const identities = new Map<string, string>()
        // The rendered tree drops detached groups. Their live image records
        // still belong to the branch. Explicit item erases need no resources.
        for (const block of images) {
            const key = itemKey(block)
            if (deleted.has(key)) continue
            if (!block.image || block.image.uuid.value.length !== 16 || block.version.current > 2 ||
                block.extraData.length || block.extraValueData.length) throw Error('unsupported native image placement')
            const uuid = bytesToUuidLE(block.image.uuid.value)
            const prior = identities.get(key)
            if (prior !== undefined && prior !== uuid) throw Error('conflicting native image placement')
            identities.set(key, uuid)
            const name = registry.get(uuid)
            if (!safeName(name)) throw Error('unresolved native image name')
            referenced.add(name)
        }
        return referenced
    } catch (error) {
        throw Error(label + ' page is unsupported: ' + (error instanceof Error ? error.message : String(error)))
    }
}

export function verifyNativeCapture(directory: string, expectedManifestSha256?: string) {
    if (expectedManifestSha256 !== undefined && !digest.test(expectedManifestSha256)) {
        throw Error('Expected a lowercase SHA-256 manifest digest')
    }
    const root = resolve(directory)
    if (!isAbsolute(directory) || directory !== root || realpathSync(root) !== root) {
        throw Error('Use the canonical absolute capture directory with no symlink traversal')
    }
    const dirFd = openSync(root, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY)
    try {
        const origin = fstatSync(dirFd, { bigint: true })
        const mount = mountId(dirFd)
        const names = new Set(readdirSync(root))
        const verified = new Map<string, BigIntStats>()
        function checkDirectory() {
            if (realpathSync(root) !== root || !sameInode(origin, lstatSync(root, { bigint: true }))) {
                throw Error('Capture directory changed during verification')
            }
        }
        function read(name: string, limit: number) {
            if (!names.has(name)) throw Error('Archive file is absent: ' + name)
            checkDirectory()
            const path = join(root, name)
            const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
            try {
                const before = fstatSync(fd, { bigint: true })
                if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(limit) ||
                    before.dev !== origin.dev || mountId(fd) !== mount) {
                    throw Error('Aliased, invalid or oversized archive file: ' + name)
                }
                const bytes = Buffer.alloc(Number(before.size))
                let offset = 0
                while (offset < bytes.length) {
                    const count = readSync(fd, bytes, offset, bytes.length - offset, null)
                    if (count === 0) throw Error('Archive file became shorter: ' + name)
                    offset += count
                }
                if (readSync(fd, Buffer.alloc(1), 0, 1, null) !== 0 ||
                    !sameFile(before, fstatSync(fd, { bigint: true })) ||
                    !sameFile(before, lstatSync(path, { bigint: true }))) {
                    throw Error('Archive file changed during verification: ' + name)
                }
                verified.set(name, before)
                return bytes
            } finally {
                closeSync(fd)
            }
        }
        function matched(entry: FileEntry, limit: number) {
            const bytes = read(entry.file, limit)
            if (sha256(bytes) !== entry.sha256) throw Error('Archive hash mismatch: ' + entry.file)
            return bytes
        }
        function verifyBranch(branch: Branch, label: string) {
            const referenced = branch.page
                ? referencedImages(matched(branch.page, MAX_PAGE), label)
                : new Set<string>()
            const assets = new Map(branch.assets.map(asset => [asset.name, asset]))
            for (const name of referenced) {
                if (!assets.has(name)) throw Error(label + ' image is missing from the archive inventory: ' + name)
            }
            for (const asset of branch.assets) {
                if (matched(asset, MAX_ASSET).length === 0 && referenced.has(asset.name)) {
                    throw Error(label + ' image is empty: ' + asset.name)
                }
            }
            return { pageSha256: branch.page?.sha256 ?? null,
                images: [...referenced].sort().map(name => ({ name, sha256: assets.get(name)!.sha256 })) }
        }

        const manifest = read(manifestFile, MAX_MANIFEST)
        const manifestSha256 = sha256(manifest)
        if (expectedManifestSha256 !== undefined && manifestSha256 !== expectedManifestSha256) {
            throw Error('Archive manifest does not match the staged capture receipt')
        }
        const parsed = parseManifest(manifest)
        if ((parsed.version !== 1 && parsed.version !== 2 && parsed.version !== 3) || !identifier(parsed.captureId) || !identifier(parsed.doc) ||
            !identifier(parsed.page) || basename(root) !== 'capture-' + parsed.captureId.toLowerCase()) {
            throw Error('Invalid capture version, identity or archive directory name')
        }

        const files = new Set([manifestFile])
        const local = parseBranch(parsed.local, 'local', files)
        const incoming = parseBranch(parsed.incoming, 'incoming', files)
        const missingPages = Number(local.page === null) + Number(incoming.page === null)
        const observed = parsed.version === 3
        if (observed ? !local.page || !!incoming.page || incoming.assets.length !== 0
            : missingPages !== parsed.version - 1) throw Error('Capture page presence does not match its version')
        const result = {
            captureId: parsed.captureId, doc: parsed.doc, page: parsed.page,
            manifestSha256, local: verifyBranch(local, 'local'),
            incoming: verifyBranch(incoming, 'incoming'), ...(observed ? { observed: true } : {}),
        }
        checkDirectory()
        for (const [name, before] of verified) {
            if (!sameFile(before, lstatSync(join(root, name), { bigint: true }))) {
                throw Error('Archive file changed during verification: ' + name)
            }
        }
        return result
    } finally {
        closeSync(dirFd)
    }
}
