// Diagnostics have no transport. The optional listener belongs to the current
// private editor. Capture it at start so a late result cannot change accounts.
const kinds = [
    'paste', 'cut', 'draw', 'move', 'resize', 'erase', 'duplicate', 'delete', 'undo', 'redo',
    'image', 'text', 'format', 'edit', 'open', 'upload', 'sync', 'download',
    'macOpen', 'macSave', 'macSend',
] as const
const results = [
    'saved', 'unchanged', 'ready', 'replied', 'confirmed', 'deferred', 'cancelled',
    'failed', 'savedBeforeError', 'received', 'waiting',
] as const
const stages = [
    'input', 'schedule', 'project', 'localQueue', 'queueAndLock', 'readPage',
    'preparePage', 'allocate', 'applyChanges', 'checkPage', 'seal', 'storage',
    'localReplay', 'rebind', 'finish', 'uploadQueue', 'checkOutbox', 'authorize',
    'waitForReply', 'retryWait', 'readReply', 'refresh', 'objects', 'append',
    'confirm', 'readBody', 'verify', 'adopt', 'openNotebook', 'openEditor',
    'readDraft', 'checkDraft', 'writeDraft', 'sendDraft', 'other',
] as const

export type TimingKind = typeof kinds[number]
export type TimingResult = typeof results[number]
export type TimingStage = typeof stages[number]
export type LocalTiming = {
    at: number
    kind: TimingKind
    result: TimingResult
    stages: [TimingStage, number][]
    bytes?: number
    count?: number
}

const limit = 24
const day = 86_400_000
const integer = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

/** Only copy closed vocabulary and bounded numbers, including on import from
 * the Mac frame and on re-reading local storage. No arbitrary properties. */
export function checkedTiming(value: unknown): LocalTiming | undefined {
    try {
        if (!value || typeof value !== 'object') return
        const { at, kind, result, stages: input, bytes, count } = value as LocalTiming
        if (!integer(at) || at > 8.64e15 || !kinds.includes(kind) || !results.includes(result) ||
            !Array.isArray(input) || !input.length || input.length > limit ||
            (bytes !== undefined && !integer(bytes)) || (count !== undefined && !integer(count))) return
        const row: LocalTiming = { at, kind, result, stages: [] }
        for (const pair of input) {
            if (!Array.isArray(pair) || pair.length !== 2) return
            const [name, ms] = pair
            if (!stages.includes(name) || !Number.isFinite(ms) || ms < 0 || ms > day) return
            row.stages.push([name, Math.round(ms * 100) / 100])
        }
        if (bytes !== undefined) row.bytes = bytes
        if (count !== undefined) row.count = count
        return row
    } catch { return }
}

type Listener = (row: LocalTiming) => void
let listener: Listener | undefined

export function listenTimings(receive: Listener) {
    listener = receive
    return () => { if (listener === receive) listener = undefined }
}

// Consecutive intervals use a monotonic clock. The wall clock is for finding
// an incident locally, never for subtracting times across different devices.
export function startTiming(kind: TimingKind) {
    const receive = listener
    if (!receive) return
    try {
        const at = Date.now()
        let previous = performance.now()
        const spans: LocalTiming['stages'] = []
        let done = false
        function end(stage: TimingStage) {
            if (done) return
            try {
                const now = performance.now()
                const ms = now - previous
                previous = now
                if (spans.length < limit - 1) spans.push([stage, ms])
                else if (spans.length < limit) spans.push(['other', ms])
                else spans[limit - 1]![1] += ms
            } catch { done = true }
        }
        return {
            end,
            durable: false,
            finish(result: TimingResult, stage: TimingStage, detail?: { bytes?: number, count?: number }) {
                if (done || receive !== listener) return
                end(stage)
                if (done) return
                done = true
                try {
                    const row = checkedTiming({ at, kind, result, stages: spans, ...detail })
                    if (row) receive(row)
                } catch { /* Timing must never turn a successful save into a retry. */ }
            },
        }
    } catch { return }
}

export type Timing = ReturnType<typeof startTiming>
