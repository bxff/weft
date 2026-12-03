import { expect, test } from 'bun:test'
import { pdfCacheBlocks } from './pdfByteCache'

const MiB = 1024 * 1024

test('a PDF at the whole-file cutoff schedules all of its blocks', () => {
    const size = 96 * MiB
    const blocks = pdfCacheBlocks(size, [64 * MiB])
    expect(blocks.slice(0, 3)).toEqual([0, 95 * MiB, 64 * MiB])
    expect([...blocks].sort((a, b) => a - b)).toEqual(
        Array.from({ length: 96 }, (_, block) => block * MiB),
    )
})

test('a larger PDF keeps the early blocks and concentrates its budget near recent reads', () => {
    const size = 220 * MiB + 29
    const blocks = pdfCacheBlocks(size, [180 * MiB, 144 * MiB])
    expect(blocks).toHaveLength(24)
    expect(new Set(blocks).size).toBe(24)
    expect(blocks.slice(0, 4)).toEqual([0, 220 * MiB, 180 * MiB, 144 * MiB])
    expect(blocks).toContain(1 * MiB)
    expect(blocks).toContain(2 * MiB)
    expect(blocks.filter(offset => offset >= 130 * MiB && offset < 200 * MiB)).toHaveLength(20)
})
