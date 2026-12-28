import { createHash } from 'node:crypto'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Emit the native big-endian v8 file records independently of the reader.
export async function index(root: string, names: string[]) {
    const entries = []
    for (const name of names) {
        const path = join(root, name)
        const file = await stat(path, { bigint: true })
        const size = Buffer.byteLength(name)
        const row = Buffer.alloc(8 + size + 64)
        row.writeUInt32BE(3)
        row.writeUInt32BE(size, 4)
        row.write(name, 8)
        row.writeUInt32BE(32, 8 + size)
        createHash('sha256').update(await readFile(path)).digest().copy(row, 12 + size)
        row.writeBigUInt64BE(file.size, 56 + size)
        row.writeBigUInt64BE(file.mtimeNs / 1_000_000n, 64 + size)
        entries.push(row)
    }
    const header = Buffer.alloc(24)
    header.writeUInt32BE(12)
    header.write('rM sync tree', 4)
    header.writeUInt32BE(8, 16)
    header.writeUInt32BE(entries.length, 20)
    const bytes = Buffer.concat([header, ...entries])
    await writeFile(join(root, '.tree'), bytes)
    return bytes
}
