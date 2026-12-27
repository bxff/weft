import { crc32, deflateRawSync } from 'node:zlib'

// Build small ZIP fixtures independently of the browser and USB readers.
export function zip(members: [string, Uint8Array | string][], failCrc = false) {
    const local: Uint8Array[] = []
    const central: Buffer[] = []
    let offset = 0
    for (const [name, value] of members) {
        const filename = Buffer.from(name)
        const data = typeof value === 'string' ? Buffer.from(value) : value
        const stored = name === 'mimetype' || data.length >= 100_000_000
        const compressed = stored ? data : deflateRawSync(data)
        const header = Buffer.alloc(30)
        header.writeUInt32LE(0x04034b50)
        header.writeUInt16LE(20, 4)
        header.writeUInt16LE(stored ? 0 : 8, 8)
        header.writeUInt32LE(crc32(data) + Number(failCrc), 14)
        header.writeUInt32LE(compressed.length, 18)
        header.writeUInt32LE(data.length, 22)
        header.writeUInt16LE(filename.length, 26)
        local.push(header, filename, compressed)
        const index = Buffer.alloc(46)
        index.writeUInt32LE(0x02014b50)
        header.copy(index, 6, 4, 30)
        index.writeUInt32LE(offset, 42)
        central.push(index, filename)
        offset += header.length + filename.length + compressed.length
    }
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50)
    end.writeUInt16LE(members.length, 8)
    end.writeUInt16LE(members.length, 10)
    end.writeUInt32LE(Buffer.concat(central).length, 12)
    end.writeUInt32LE(offset, 16)
    return Buffer.concat([...local, ...central, end])
}
