import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
    USB_IMPORT_LIMIT, USB_ORIGIN, displayStockPath, listStockFolder, readStockPayloadDigest, scanStockLibrary,
    stockPayloadDigest, uploadStockArchive, verifyStockBackup, type BackupReport, type SavedDocument, type StockItem,
} from './backup'

function nameKey(name: string) {
    return name.normalize('NFKC').trim().toLowerCase()
}

function restorePlan(backup: BackupReport, tablet: StockItem[], toRoot: boolean) {
    const paths = new Map([['library', { id: '', sourcePath: [] as string[] }]])
    const destinations = new Map<string, StockItem[]>()
    const names = new Set<string>()
    const ids = new Map(tablet.map(item => [item.id, item]))
    for (const item of tablet) {
        const key = JSON.stringify(item.sourcePath.map(nameKey))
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
            const matches = destinations.get(JSON.stringify(folder.sourcePath.map(nameKey)))?.filter(item => item.kind === 'folder')
            const match = matches?.[0]
            if (matches?.length !== 1 || !match || mappedFolders.has(match.id)) {
                throw Error(`Create a uniquely named folder for ${displayStockPath(folder.sourcePath)} on the tablet first, or use --to-root.`)
            }
            mappedFolders.add(match.id)
            paths.set(folder.localPath, { id: match.id, sourcePath: folder.sourcePath })
        }
    }
    return backup.documents.map(saved => {
        const { document } = saved
        const parent = paths.get(toRoot ? 'library' : dirname(document.localPath))
        const title = document.sourcePath.at(-1)
        const label = displayStockPath(document.sourcePath)
        if (!parent || !title || (!toRoot && JSON.stringify([...parent.sourcePath, title]) !== JSON.stringify(document.sourcePath))) {
            throw Error('The backup document inventory is inconsistent.')
        }
        const filename = basename(document.localPath)
        const expectedNames = new Set([title, basename(filename, '.rmdoc')].map(nameKey))
        const matches: StockItem[] = []
        for (const name of expectedNames) {
            const key = JSON.stringify([...parent.sourcePath.map(nameKey), name])
            if (names.has(key)) throw Error(`The backup contains more than one item named ${label} at its restore destination.`)
            names.add(key)
            matches.push(...(destinations.get(key) ?? []))
        }
        const existing = matches[0]
        if (matches.length > 1 || (existing && existing.kind !== 'document')) {
            throw Error(`There is a name conflict for ${label} at its restore destination.`)
        }
        const original = ids.get(document.id.toLowerCase())
        if (original && original.id !== existing?.id) throw Error(`${label} already exists elsewhere on the tablet.`)
        return { saved, destination: parent.id, filename, label, expectedNames, existing }
    })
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
    confirm?: () => Promise<boolean>
    origin?: string
    signal?: AbortSignal
    log?: Pick<Console, 'log'>
}) {
    const { origin = USB_ORIGIN, signal, log = console } = options
    const root = await realpath(options.input)
    const backup = await verifyStockBackup(root, signal)
    if (!backup.downloadComplete) {
        const invalid = backup.documents.find(doc => doc.error)
        throw Error(invalid
            ? `The backup did not verify. ${displayStockPath(invalid.document.sourcePath)}: ${invalid.error}`
            : 'This backup was incomplete. Restore requires a complete, verified backup.')
    }
    if (backup.overUsbImportLimit) {
        const oversized = backup.documents.find(doc => doc.overUsbImportLimit)!
        throw Error(`${displayStockPath(oversized.document.sourcePath)} exceeds the tablet’s 100 MB USB import limit. No files were uploaded.`)
    }
    const plan = restorePlan(backup, await scanStockLibrary(origin, signal), Boolean(options.toRoot))
    const pending: typeof plan = []
    for (const item of plan) {
        if (!item.existing) {
            pending.push(item)
            continue
        }
        const archive = await verifiedUploadBytes(root, item.saved)
        const expected = await stockPayloadDigest(archive, item.saved.document, signal)
        if (expected !== await readStockPayloadDigest(origin, item.existing, signal)) {
            throw Error(`${item.label} already exists at its destination, but its native contents differ. No files were uploaded.`)
        }
        log.log(`Already verified ${item.label}.`)
    }
    if (!pending.length) {
        log.log(`Verified all ${plan.length} documents on the tablet. No uploads needed.`)
        return
    }
    log.log(`${options.dryRun ? 'Would import' : 'Ready to import'} ${pending.length} native document(s) ${options.toRoot ? 'into My files' : 'into their original folder paths'}.`)
    if (options.dryRun) return
    if (!options.confirm || !await options.confirm()) return
    let verified = plan.length - pending.length
    for (const item of pending) {
        let sent = false
        try {
            signal?.throwIfAborted()
            const archive = await verifiedUploadBytes(root, item.saved)
            const expected = await stockPayloadDigest(archive, item.saved.document, signal)
            // Stock upload uses the last folder listed. List the destination
            // immediately before POST and confirm the new entry there afterward.
            const before = await listStockFolder(origin, item.destination, signal)
            if (before.some(entry => item.expectedNames.has(nameKey(entry.name)) || entry.id === item.saved.document.id.toLowerCase())) {
                throw Error('A matching item appeared at the destination before upload.')
            }
            const existing = new Set(before.map(entry => entry.id))
            sent = true
            await uploadStockArchive(origin, item.filename, archive, signal)
            for (let attempt = 0; ; attempt++) {
                const after = await listStockFolder(origin, item.destination, signal)
                const added = after.filter(entry => !existing.has(entry.id) && entry.kind === 'document' && item.expectedNames.has(nameKey(entry.name)))
                if (added.length === 1) {
                    if (expected !== await readStockPayloadDigest(origin, added[0]!, signal)) {
                        throw Error('The tablet accepted the archive, but its native contents did not match the backup.')
                    }
                    break
                }
                if (added.length > 1 || attempt === 5) throw Error('The import could not be confirmed in its destination.')
                await delay(500, undefined, { signal })
            }
            verified++
            log.log(`Imported and verified ${item.label}.`)
        } catch (error) {
            const message = error instanceof Error ? error.message : 'USB restore interrupted.'
            throw Error(`Stopped after verifying ${verified} of ${plan.length} documents at ${item.label}. ${message}${sent ? ' Check the tablet before retrying because this upload may have completed.' : ''}`)
        }
    }
    log.log(`Verified all ${plan.length} documents on the tablet.`)
}
