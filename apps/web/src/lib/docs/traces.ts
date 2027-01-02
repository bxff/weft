export interface Edit {
    action: string
    ms: number[]
    extra: number[][]
    total: number
    ink: number
    inkAdded?: number
    inkRemoved?: number
    file: number
    up: number
    moves?: number
    rekeys?: number
    lead?: number
    error?: number
    commits?: number
    objects?: number
    aborted?: number
    down?: number
    incomplete?: number
    lower?: number
    upper?: number
    outside?: number
}

export interface Recording {
    name: string
    featured?: string
    page?: string
    edition?: string
    kind: string
    end: string
    seed: boolean
    note: string
    lanes: string[]
    sections: { title: string, labels: string[], caption: string }[]
    rows: Edit[]
}

export function distribution(values: number[]) {
    const sorted = values.slice().sort((a, b) => a - b)
    const n = values.length
    return {
        mean: values.reduce((a, b) => a + b, 0) / n,
        median: (sorted[(n - 1) >> 1] + sorted[n >> 1]) / 2,
        p95: sorted[Math.ceil(n * 0.95) - 1],
        max: sorted[n - 1],
    }
}

export function scaleFor(rows: Edit[]) {
    const height = Math.max(...rows.map(r => r.total))
    const unit = 10 ** Math.floor(Math.log10(height / 4))
    const step = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(x => x * unit * 4 >= height)!
    return step * unit * 4
}

// The recorded interval starts at the last input event. The action up
// to that point is separate, including all pauses and browser activity.
export function fromFirstInput(row: Edit) {
    return (row.lead ?? 0) + row.total
}

export function visibleStages(rec: Recording): Recording {
    if (rec.kind !== 'usb' || rec.rows.some(row => row.ms[3] > 0)) return rec
    return {
        ...rec,
        lanes: rec.lanes.slice(0, 3),
        rows: rec.rows.map(row => ({ ...row, ms: row.ms.slice(0, 3) })),
    }
}

export function edits(rec: Recording) {
    return rec.seed ? rec.rows.slice(1) : rec.rows
}

// Match by command and position. A partial or different workload must never
// silently become a baseline, even if it used the same starting page.
export function canCompare(current: Recording, prior: Recording) {
    if (!current.page || current.page !== prior.page || current === prior ||
        current.kind !== prior.kind || current.end !== prior.end ||
        current.lanes.length !== prior.lanes.length ||
        !current.lanes.every((lane, i) => lane === prior.lanes[i])) return false
    const rows = edits(current)
    const before = edits(prior)
    return rows.length === before.length && rows.every((r, i) => r.action === before[i].action)
}

// The two sections have consecutive intervals. Overlapping tasks and the
// browser response are shown separately and cannot be ranked in either.
export function longestStep(rec: Recording, row: Edit, title: 'Browser save' | 'Tablet receiver') {
    const section = rec.sections.findIndex(s => s.title === title)
    if (section === -1) return
    const times = row.extra[section]
    const duration = Math.max(...times)
    if (!(duration > 0)) return
    return { name: rec.sections[section].labels[times.indexOf(duration)], duration }
}

export function strokeChange(row: Edit) {
    const { inkAdded: added, inkRemoved: removed } = row
    if (added === undefined || removed === undefined) return
    if (added === 0 && removed === 0) {
        if (row.action === 'Paste PNG') return 'The page gained a picture. Its pen strokes stayed in place.'
        return 'The text changed. No pen strokes were added or removed.'
    }
    const marks = (n: number) => n === 1 ? '1 stroke' : n + ' strokes'
    if (added && removed) return `Weft removed ${marks(removed)} and added ${marks(added)}.`
    return added ? `Weft added ${marks(added)}.` : `Weft removed ${marks(removed)}.`
}

// Each row explains the build as a whole. It cannot by itself attribute a
// change in elapsed time to a particular optimization.
export const runChanges: Record<string, string> = {
    'Initial run': 'This is the first complete 32-command comparison for this page. It already includes earlier fixes for the save timer and the tablet’s image-directory wait.',
    'After reuse': 'The receiver keeps the last verified page and its live stroke IDs. It can apply a new edit without replaying old saves when it can account for all the affected records.',
    'Shared builder': 'When rebuilding the page, Weft checks file lengths before comparing bytes, reuses ordered IDs and sorts erasure boundaries together. This changes the cost of reconstruction.',
    'Parallel write': 'The receiver can begin writing a private page while it checks the file it would replace. It still waits for a recoverable installation before publishing.',
    'Shared page': 'The installer borrows the exact bytes the journal built. A 2 MiB cutoff used to discard the prepared copy of a large page and force another read.',
    'Text layout': 'The editor reuses unchanged stroke properties when text changes the position of anchored ink. Moving a paragraph can still reposition thousands of strokes.',
    'One index': 'The receiver keeps one index of native items while resolving edits and emitting the file. It still orders the distinct IDs and checks erasures and hidden moves.',
    'File checks': 'The receiver compares the installed file directly with the immutable result when available. It still checks the entire file.',
    'Layer order': 'The editor places new shapes in the available gaps on their layer. It keeps the existing order keys of unaffected shapes whenever possible.',
    'Image records': 'The receiver updates the page’s image list together with the image placement. It checks that the referenced image is available.',
    'Page checks': 'The receiver carries the page fingerprint and image list it computed into delivery checks. A different version needs fresh evidence.',
    'Stroke positions': 'A deleted mark can still tell us where a later mark belongs. Keeping its position in the sequence avoids bringing it back or rebuilding the page to place its neighbor.',
    'Point buffers': 'The native format code reuses space for pen samples when it reads and writes strokes. Every coordinate and pen channel still travels through the codec.',
    'Writer counters': 'Weft removed the per-page counter list from the signing request. The browser still reserves native stroke numbers with the local save.',
    'Grouped writes': 'For a change with several files, Weft can prepare one private page while it checks the group and records how to recover it. An image must be available before the page refers to it.',
    'Text planning': 'The editor copies text and author records to plan a formatting change. It had copied the existing ink as well.',
    'SVG layers': 'This experiment changed how Chromium painted ink. The current renderer omits that experiment.',
    'File comparison': 'The tablet can compare a matching portion of the existing file with the prepared page instead of hashing that portion again. It still reads the bytes.',
    'Changed records': 'This experiment checked the changed record boundaries instead of decoding the whole candidate a second time. A retry exposed a problem with how the draft was shared.',
    'Isolated drafts': 'Each attempt starts from its own page draft. A retry cannot accidentally apply the first attempt’s text a second time.',
    'Parallel reads (rejected)': 'Starting storage reads sooner made them overlap other work but did not consistently reduce the full wait. We left this experiment out.',
    'Outbox check': 'The browser reads at most two pending keys to distinguish one upload from a backlog. A backlog still needs to be reconciled in order.',
    'Layer edits': 'The receiver checks the order of records in the affected layers. It can update an interior stroke or an erasure without rebuilding unrelated layers.',
    'Mixed ink': 'One change can erase old ink and add new strokes. Weft checks their order and ownership together.',
    'Packed samples': 'During a save, the browser validates native pen samples and keeps them packed until an operation needs their individual values.',
    'Return to ink': 'An erase looks up which native strokes disappeared before opening the layer tree. When an intervening shape goes away, the browser can show its preserved ink again if all marks, their order, colors and view still match.',
    'Stroke bounds': 'The browser calculates the bottom of a stroke as it checks the samples. It can then measure the page without unpacking every original stroke. Exposed points are checked directly.',
}

export function rebuildTime(recording: Recording, edit: Edit) {
    const i = recording.sections.findIndex(section => section.title === 'Inside a full native rebuild')
    if (i < 0) return undefined
    return edit.extra[i].reduce((total, ms) => total + ms, 0)
}
