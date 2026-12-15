import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
    USB_IMPORT_LIMIT, USB_ORIGIN, displayStockPath, fingerprint, listStockFolder, readStockPayloadDigest, scanStockLibrary,
    uploadStockArchive, usbImportBlocker, verifyStockBackup, type BackupReport, type SavedDocument, type StockItem,
} from './backup'

function restorePlan(backup: BackupReport, tablet: StockItem[], toRoot: boolean) {
    const paths = new Map([['library', { id: '', sourcePath: [] as string[] }]])
    const destinations = new Map<string, StockItem[]>()
    const ids = new Map(tablet.map(item => [item.id, item]))
    for (const item of tablet) {
        const key = JSON.stringify(item.sourcePath)
        const matches = destinations.get(key) ?? []
        matches.push(item)
        destinations.set(key, matches)
    }
    if (!toRoot) {
        const mappedFolders = new Set<string>()
        for (const folder of [...backup.folders].sort((a, b) => a.sourcePath.length - b.sourcePath.length)) {
            const parent = paths.get(dirname(folder.localPath))
            const title = folder.sourcePath.at(-1)
            if (!parent || !title || JSON.stringify([...parent.sourcePath, title]) !== JSON.stringify(folder.sourcePath)) {
                throw Error('The backup folder inventory is inconsistent.')
            }
            const matches = destinations.get(JSON.stringify(folder.sourcePath))?.filter(item => item.kind === 'folder')
            const match = matches?.[0]
            if (matches?.length !== 1 || !match || mappedFolders.has(match.id)) {
                throw Error(`Create a uniquely named folder for ${displayStockPath(folder.sourcePath)} on the tablet first, or use --to-root.`)
            }
            mappedFolders.add(match.id)
            paths.set(folder.localPath, { id: match.id, sourcePath: folder.sourcePath })
        }
    }
    const groups = new Map<string, { existing: StockItem[]; seen: Set<string> }>()
    return backup.documents.map(saved => {
        const { document } = saved
        const parent = paths.get(toRoot ? 'library' : dirname(document.localPath))
        const title = document.sourcePath.at(-1)
        const label = displayStockPath(document.sourcePath)
        if (!parent || !title || (!toRoot && JSON.stringify([...parent.sourcePath, title]) !== JSON.stringify(document.sourcePath))) {
            throw Error('The backup document inventory is inconsistent.')
        }
        const key = JSON.stringify([...parent.sourcePath, title])
        const existing = destinations.get(key) ?? []
        if (existing.some(item => item.kind !== 'document')) {
            throw Error(`There is a name conflict for ${label} at its restore destination.`)
        }
        const original = ids.get(document.id.toLowerCase())
        if (original && !existing.includes(original)) throw Error(`${label} already exists elsewhere on the tablet.`)
        const group = groups.get(key) ?? { existing, seen: new Set(existing.map(item => item.id)) }
        groups.set(key, group)
        return { saved, destination: parent.id, title, label, group }
    })
}

function pendingPath(root: string, saved: SavedDocument) {
    return join(root, `.weft-restore-${saved.document.id.toLowerCase()}.pending`)
}

function unconfirmed(path: string) {
    return Error(`An earlier upload is unconfirmed. Check My files and other folders for a copy. If it did not import, remove ${JSON.stringify(path)} and retry.`)
}

async function verifiedUploadBytes(root: string, saved: SavedDocument) {
    const path = join(root, saved.document.localPath)
    if (await realpath(path) !== path) throw Error('The saved archive path changed after verification.')
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
        const info = await file.stat()
        if (!info.isFile() || info.size !== saved.archiveBytes || info.size > USB_IMPORT_LIMIT) {
            throw Error('The saved archive size changed after verification.')
        }
        const bytes = Buffer.alloc(info.size)
        // Read only the verified size, even if a file grows while it is open.
        for (let offset = 0; offset < bytes.length;) {
            const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
            if (!bytesRead) throw Error('The saved archive changed after verification.')
            offset += bytesRead
        }
        if (createHash('sha256').update(bytes).digest('hex') !== saved.archiveSha256) {
            throw Error('The saved archive checksum changed after verification.')
        }
        return bytes
    } finally {
        await file.close()
    }
}

export async function restoreUsbBackup(options: {
    input: string
    toRoot?: boolean
    dryRun?: boolean
    beforeReset?: boolean
    confirm?: () => Promise<boolean>
    origin?: string
    signal?: AbortSignal
    log?: Pick<Console, 'log'>
}) {
    const { origin = USB_ORIGIN, signal, log = console } = options
    const root = await realpath(options.input)
    const backup = await verifyStockBackup(root, signal, true)
    if (!backup.downloadComplete) {
        const invalid = backup.documents.find(doc => doc.error)
        throw Error(invalid
            ? `The backup did not verify. ${displayStockPath(invalid.document.sourcePath)}: ${invalid.error}`
            : 'This backup was incomplete. Restore requires a complete, verified backup.')
    }
    const blocked = usbImportBlocker(backup, options.toRoot)
    if (blocked) throw Error(`${blocked}\nNo files were uploaded.`)
    const tablet = await scanStockLibrary(origin, signal)
    const checkInventory = (items: StockItem[]) => {
        if (fingerprint(items) !== fingerprint([...backup.folders, ...backup.documents.map(row => row.document)])) {
            throw Error('The tablet inventory differs from the backup. Make a new backup and check it again.')
        }
    }
    if (options.beforeReset) checkInventory(tablet)
    const plan = restorePlan(backup, tablet, Boolean(options.toRoot))
    const verifiedCopies = new Set<(typeof plan)[number]>()
    const groups = Map.groupBy(plan, item => item.group)
    for (const [group, candidates] of groups) {
        const originals = new Map(candidates.map(item => [item.saved.document.id, item]))
        const existing = [...group.existing].sort((a, b) => Number(originals.has(b.id)) - Number(originals.has(a.id)))
        for (const entry of existing) {
            const digest = await readStockPayloadDigest(origin, entry, signal)
            const original = originals.get(entry.id)
            const copy = original ?? candidates.find(item => !verifiedCopies.has(item) && item.saved.payloadDigest === digest)
            if (!copy || verifiedCopies.has(copy) || copy.saved.payloadDigest !== digest) {
                if (options.beforeReset) throw Error(`${candidates[0]!.label} differs from the backup. Make a new backup and check it again.`)
                throw Error(`${candidates[0]!.label} already exists at its destination, but its native contents differ or there are extra copies. No files were uploaded.`)
            }
            verifiedCopies.add(copy)
            log.log(`Already verified ${copy.label}.`)
        }
    }
    const pending = plan.filter(item => !verifiedCopies.has(item))
    // After a reset every original can need uploading, including copies
    // still present today. A prior interrupted upload can block that retry.
    for (const item of options.beforeReset ? plan : pending) {
        const path = pendingPath(root, item.saved)
        try {
            await lstat(path)
        } catch (error) {
            if (typeof error === 'object' && error && 'code' in error && error.code === 'ENOENT') continue
            throw error
        }
        if (options.beforeReset) throw Error(`A prior restore of ${item.label} is unconfirmed. Make a fresh backup in a new folder.`)
        throw unconfirmed(path)
    }
    if (options.beforeReset) {
        if (pending.length) throw Error('Some documents could not be verified.')
        checkInventory(await scanStockLibrary(origin, signal))
        const count = (n: number, item: string) => `${n} ${item}${n === 1 ? '' : 's'}`
        log.log(`Verified ${count(plan.length, 'document')} and ${count(backup.folders.length, 'folder')} in My files. No uploads performed.`)
        return
    }
    if (!pending.length) {
        log.log(`Verified all ${plan.length} documents in this backup. No uploads needed.`)
        return
    }
    log.log(`${options.dryRun ? 'Would import' : 'Ready to import'} ${pending.length} native document(s) ${options.toRoot ? 'into My files' : 'into their original folder paths'}.`)
    if (options.dryRun) return
    if (!options.confirm || !await options.confirm()) return
    let verified = plan.length - pending.length
    for (const item of pending) {
        let sent = false
        let markerCreated = false
        const marker = pendingPath(root, item.saved)
        try {
            signal?.throwIfAborted()
            const archive = await verifiedUploadBytes(root, item.saved)
            // Keep a local marker if the process exits between POST and readback.
            const file = await open(marker, 'wx', 0o600)
            markerCreated = true
            try { await file.sync() } finally { await file.close() }
            // Stock upload uses the last folder listed. List the destination
            // immediately before POST and confirm the new entry there afterward.
            const before = await listStockFolder(origin, item.destination, signal)
            const visible = before.filter(entry => entry.name === item.title)
            if (visible.length !== item.group.seen.size || visible.some(entry => !item.group.seen.has(entry.id))) {
                throw Error('Matching items changed at the destination before upload.')
            }
            const existing = new Set(before.map(entry => entry.id))
            sent = true
            await uploadStockArchive(origin, basename(item.saved.document.localPath), archive, signal)
            for (let attempt = 0; ; attempt++) {
                const after = await listStockFolder(origin, item.destination, signal)
                const added = after.filter(entry => !existing.has(entry.id) && entry.kind === 'document' && entry.name === item.title)
                if (added.length === 1) {
                    if (item.saved.payloadDigest !== await readStockPayloadDigest(origin, added[0]!, signal)) {
                        throw Error('The tablet accepted the archive, but its native contents did not match the backup.')
                    }
                    item.group.seen.add(added[0]!.id)
                    break
                }
                if (added.length > 1 || attempt === 5) throw Error('The import could not be confirmed in its destination.')
                await delay(500, undefined, { signal })
            }
            verified++
            await rm(marker)
            log.log(`Imported and verified ${item.label}.`)
        } catch (error) {
            if (markerCreated && !sent) await rm(marker, { force: true })
            const message = !markerCreated && typeof error === 'object' && error && 'code' in error && error.code === 'EEXIST'
                ? unconfirmed(marker).message : error instanceof Error ? error.message : 'USB restore interrupted.'
            throw Error(`Stopped after verifying ${verified} of ${plan.length} documents at ${item.label}. ${message}${sent ? ' Check the tablet before retrying because this upload may have completed.' : ''}`)
        }
    }
    log.log(`Verified all ${plan.length} documents on the tablet.`)
}
