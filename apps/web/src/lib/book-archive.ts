import { BlobReader, ZipReader, type FileEntry } from '@zip.js/zip.js/lib/zip-core-native.js'

export type BookArchive = {
    names: Set<string>
    read: (name: string, limit: number) => Promise<Uint8Array>
}

const maxExpanded = 192 << 20

// Keep the compressed book in the File. Only materialize a member when
// the catalogue or spine references it. The actual output is capped too.
export async function inArchive<T>(file: Blob, signal: AbortSignal, use: (zip: BookArchive) => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    const reader = new ZipReader(new BlobReader(file), {
        checkSignature: true, useWebWorkers: false, signal,
    })
    const entries = new Map<string, FileEntry>()
    const paths = new Set<string>()
    let remaining = maxExpanded
    try {
        for await (const entry of reader.getEntriesGenerator()) {
            signal.throwIfAborted()
            const path = entry.filename.replace(/\/$/, '')
            if (!path || path.length > 1024 || /[\\\x00-\x1f]/.test(path) ||
                path.split('/').some(part => !part || part === '.' || part === '..') ||
                paths.has(path) || paths.size >= 16384 || entry.encrypted)
                throw Error('Invalid book archive')
            paths.add(path)
            if (entry.directory) continue
            const size = entry.uncompressedSize
            if (!Number.isSafeInteger(size) || size < 0 || size > remaining ||
                entry.compressedSize > file.size || entry.filename !== path)
                throw Error('Invalid book member')
            remaining -= size
            entries.set(path, entry)
        }
        const read = async (name: string, limit: number) => {
            signal.throwIfAborted()
            const entry = entries.get(name)
            if (!entry || entry.uncompressedSize > limit) throw Error('Missing or oversized book member')
            const bytes = new Uint8Array(entry.uncompressedSize)
            let offset = 0
            await entry.getData(new WritableStream<Uint8Array>({
                write(chunk) {
                    signal.throwIfAborted()
                    if (chunk.byteLength > bytes.length - offset) throw Error('Unexpected book member length')
                    bytes.set(chunk, offset)
                    offset += chunk.length
                },
            }), { signal, checkSignature: true })
            if (offset !== bytes.length) throw Error('Incomplete book member')
            return bytes
        }
        return await use({ names: new Set(entries.keys()), read })
    } finally {
        await reader.close()
    }
}
