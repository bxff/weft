import { missing_ranges } from '../target/revisions/weft_revisions.js'
import { json, post, type Stream } from './stream'
import type { Save } from './browser'

export type SaveHeader = {
    revision: string; writer: string; sequence: number
    clock: [number, number]; time: number; action: string
}
export type RecentSaves = {
    saves: SaveHeader[]
    earlier?: (signal?: AbortSignal) => Promise<RecentSaves>
}

type Coverage = { writer: string; ranges: [number, number][] }
type Slot = Pick<SaveHeader, 'writer' | 'sequence'>
export type Cursor = {
    scope: string; generation: number
    remaining: Coverage[]; cached: SaveHeader[]; before: SaveHeader
}
const count = 30
const maxWriters = 4096
const maxCached = maxWriters + count * (count - 1)
const invalid = () => Error('Invalid save headers')
const id = (s: Slot) => s.writer + '/' + s.sequence
const clock = (a: SaveHeader, b: SaveHeader) => b.clock[0] - a.clock[0] || b.clock[1] - a.clock[1]
// All entries here belong to one stream. Match the Rust rank, including
// the logical clock and byte ordering of the hexadecimal writer ID.
const newest = (a: SaveHeader, b: SaveHeader) => clock(a, b) ||
    (a.writer === b.writer ? b.sequence - a.sequence : a.writer < b.writer ? 1 : -1)

function tail(have: Coverage[], limit: number) {
    const slots: Slot[] = []
    for (const { writer, ranges } of have) {
        let left = limit
        for (let i = ranges.length - 1; left && i >= 0; i--) {
            const [lo, hi] = ranges[i]!
            for (let sequence = hi; left && sequence >= lo; sequence--, left--) slots.push({ writer, sequence })
        }
    }
    return slots
}

function coverage(slots: Slot[]) {
    const rows: Coverage[] = []
    for (const { writer, sequence } of [...slots].sort((a, b) =>
        a.writer === b.writer ? a.sequence - b.sequence : a.writer < b.writer ? -1 : 1)) {
        if (rows.at(-1)?.writer !== writer) rows.push({ writer, ranges: [] })
        const ranges = rows.at(-1)!.ranges, last = ranges.at(-1)
        if (last && last[1] + 1 === sequence) last[1] = sequence
        else ranges.push([sequence, sequence])
    }
    return rows
}

// Freeze the relay's available positions, gaps included. A header has no
// page membership or archive flag. Keep this separate from page history,
// checkpoint coverage, recovery proofs and the local journal.
export async function recent(stream: Stream, cursor?: Cursor) {
    const { scope } = stream
    if (cursor && (cursor.scope !== scope || cursor.generation !== stream.generation)) throw Error('Notebook changed')
    const subtract = (have: Coverage[], rows: Slot[]) =>
        JSON.parse(missing_ranges(JSON.stringify(have), JSON.stringify(coverage(rows)))) as Coverage[]
    const available = cursor?.remaining ?? (await stream.inventory()).have
    // Bound the relay's inventory before copying it into WASM. Rust checks
    // ordering, identifiers and the exact inclusive slot bounds.
    if (!Array.isArray(available) || available.length > maxWriters ||
        available.some(row => !Array.isArray(row?.ranges) || row.ranges.length > 4096) ||
        available.reduce((n, row) => n + row.ranges.length, 0) > 32768) throw invalid()
    const have = cursor ? available : subtract(available, [])
    const generation = stream.generation
    const cache = new Map(cursor?.cached.map(row => [id(row), row]))

    async function get(slots: Slot[]) {
        const pending = new Map(slots.filter(s => !cache.has(id(s))).map(s => [id(s), s]))
        while (pending.size) {
            const part = [...pending.values()].slice(0, 500)
            const want = coverage(part)
            const { saves } = await json<{ saves: Save[] }>(
                await stream.request(stream.path + 'read', post({ want, headers: true })))
            // A byte limit can end a response before the slot limit. Retry
            // the remaining positions, never infer an absent edit.
            if (!Array.isArray(saves) || !saves.length || saves.length > part.length) throw invalid()
            const requested = new Set(part.map(id))
            for (const header of saves) {
                const key = id({ writer: header.writer, sequence: header.seq })
                if (!requested.delete(key) || header.generation > generation || header.body !== '') throw invalid()
                const [clock, time, action] = JSON.parse(stream.log.header(JSON.stringify(header)))
                cache.set(key, { writer: header.writer, sequence: header.seq, revision: header.commitment, clock, time, action })
                pending.delete(key)
            }
        }
        return slots.map(slot => cache.get(id(slot))!)
    }

    // With many writers only the top 30 final entries can have a second
    // entry in the result. Reuse those heads in the second read.
    const wide = have.length > count
    let candidates = await get(tail(have, wide ? 1 : count))
    if (wide) {
        candidates.sort(newest)
        const leaders = new Set(candidates.slice(0, count).map(row => row.writer))
        const selected = await get(tail(have.filter(h => leaders.has(h.writer)), count))
        candidates = selected.concat(candidates.slice(count))
    }
    candidates.sort(newest)
    const last = new Map<string, SaveHeader>()
    for (const row of candidates) {
        const prior = last.get(row.writer) ?? (cursor?.before.writer === row.writer ? cursor.before : undefined)
        if (prior && (row.sequence >= prior.sequence || !clock(prior, row)) ||
            cursor && newest(cursor.before, row) >= 0) throw invalid()
        last.set(row.writer, row)
    }
    const saves = candidates.slice(0, count)
    const remaining = subtract(have, saves)
    // A writer that falls out of the leading 30 can return on a later
    // page. Keep its already verified tail up to the maximum one-page
    // read budget. Current heads and candidates take precedence.
    const cached = candidates.slice(count)
    if (cache.size > candidates.length) {
        for (const row of candidates) cache.delete(id(row))
        for (const row of cache.values()) {
            if (cached.length >= maxCached) break
            cached.push(row)
        }
    }
    const next = remaining.length ? {
        scope, generation, remaining, cached, before: saves.at(-1)!,
    } : undefined
    // Calling earlier twice must be independent of mutations to the first result.
    return { saves: structuredClone(saves), next }
}
