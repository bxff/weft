type Range = { writer: string; ranges: [number, number][] }

// The relay returns an ordered prefix, possibly shortened by its byte
// limit. Only advance past positions we actually compared. The caller
// still needs an independently verified full packet before acting.
export async function disputedSlot<T extends { writer: string; seq: number }, P>(
    have: Range[], read: (remaining: Range[]) => Promise<T[]>, matches: (slot: T) => boolean,
    priorFor: (slot: T) => Promise<P | undefined>,
): Promise<{ other: T; prior: P } | undefined> {
    const remaining = structuredClone(have)
    while (remaining.length) {
        const headers = await read(remaining)
        if (!headers.length || headers.length > 500) throw Error('Incomplete header batch')
        for (const header of headers) {
            const row = remaining[0], range = row?.ranges[0]
            if (!row || !range || header.writer !== row.writer || header.seq !== range[0])
                throw Error('Invalid header range')
            if (!matches(header)) {
                // Earlier positions may already be isolated or covered by
                // a checkpoint without a durable local receipt. Keep looking.
                const prior = await priorFor(header)
                if (prior !== undefined) return { other: header, prior }
            }
            if (range[0] < range[1]) range[0]++
            else if (row.ranges.length > 1) row.ranges.shift()
            else remaining.shift()
        }
    }
}

// Keep access changes actionable. A temporary outage during inspection
// cannot turn a known disagreement into permission to open offline.
export function receiptError(cause?: unknown) {
    const status = (cause as { status?: number })?.status
    if (status === 401 || status === 403 || status === 404 || status === 423 || status === 426) return cause
    return Error('The relay and local save receipts disagree', { cause })
}
