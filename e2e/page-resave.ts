import { execFileSync } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { RmDocument } from '../packages/rm-format/src/index'

// This hook is only used for small, generated v6 pages on the disposable
// relay. An external reader gets one page on stdin, never a tablet profile.
export function saveThroughReader(bytes: Uint8Array, counterOnly = false): Buffer {
    const input = Buffer.from(bytes)
    const executable = process.env.WEFT_TEST_PAGE_READER
    if (executable === undefined && !counterOnly) return input
    const doc = RmDocument.parse(input)
    const info = doc.blocks.find(b => b.type === 'pageInfo')
    if (!info) throw Error('Expected a generated page with PageInfo')
    const nextLoad = info.loadsCount + 1
    if (executable === undefined) {
        // Exercise the same-file/different-bytes boundary in public CI.
        // Changing one known counter does not stand in for a reader run.
        info.loadsCount = nextLoad
        return Buffer.from(doc.serialize())
    }
    if (!isAbsolute(executable)) throw Error('Use an absolute path to the local page reader')
    const saved = execFileSync(executable, [], {
        input, env: {}, timeout: 15_000, maxBuffer: 4 * 1024 * 1024,
    })
    const result = RmDocument.parse(saved, { strictFraming: true }).blocks.filter(b => b.type === 'pageInfo')
    if (result.length !== 1 || result[0]!.loadsCount !== nextLoad || result[0]!.mergesCount !== info.mergesCount)
        throw Error('Expected exactly one reader load and no merge')
    return saved
}
