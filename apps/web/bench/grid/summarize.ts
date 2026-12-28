import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { isDeepStrictEqual } from 'node:util'
import { boards, layout, type measure } from '../../../../e2e/paint-grid'

type Sample = ReturnType<typeof measure>
type Metric = { id: string; cell: Sample; tips?: Sample[]; overlaps?: boolean }
type Report = { comparison: string; name: string; stage: 'initial' | 'edited'; rmSha256: string
    sdkPngSha256: string; modelRgbaSha256: string; metrics: Metric[] }
const [mode, ...directories] = process.argv.slice(2)
if (!mode || !directories.length) throw Error('Usage: bun summarize.ts MODE RESULTS_DIR ...')
const filter = process.env.WEFT_SHAPE_MATCH
const selected = boards(mode).filter(b => !filter || new RegExp(filter).test(b.name))
if (!selected.length) throw Error('No boards selected')
const expected = new Map(selected.flatMap(b => ['initial', 'edited'].map(stage =>
    [b.name + '/' + stage, layout(b)] as const)))
const reports = new Map<string, Report>()
for (const directory of directories) {
    const run = JSON.parse(readFileSync(join(directory, '.last-run.json'), 'utf8'))
    if (run.status !== 'passed' || run.failedTests?.length !== 0) throw Error('Run did not pass ' + directory)
    for (const rel of readdirSync(directory, { recursive: true, encoding: 'utf8' })) {
        if (!/(^|\/)grid-(initial|edited)\.json$/.test(rel)) continue
        const r: Report & { grid: unknown; width: number; height: number } = JSON.parse(readFileSync(join(directory, rel), 'utf8'))
        const id = r.name + '/' + r.stage
        const plan = expected.get(id)
        if (!plan) throw Error('Unexpected grid, isolate the run before summarizing: ' + rel)
        if (reports.has(id)) throw Error('Duplicate grid, do not combine retries: ' + id)
        if (r.comparison !== 'mounted SDK / Weft Paper Pro model' || r.metrics.length !== plan.cells.length ||
            r.metrics.some((m, i) => m.id !== plan.cells[i]?.id) ||
            ![r.rmSha256, r.sdkPngSha256, r.modelRgbaSha256].every(v => /^[0-9a-f]{64}$/.test(v))) {
            throw Error('Incomplete measurement ' + id)
        }
        if (!isDeepStrictEqual(r.grid, plan) || !rel.endsWith('grid-' + r.stage + '.json'))
            throw Error('Board or stage mismatch ' + id)
        const base = join(directory, rel.slice(0, -4))
        const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
        if (hash(readFileSync(base + 'rm')) !== r.rmSha256 || hash(readFileSync(base + 'sdk.png')) !== r.sdkPngSha256 ||
            hash(gunzipSync(readFileSync(base + 'model.rgba.gz'), { maxOutputLength: 16 << 20 })) !== r.modelRgbaSha256)
            throw Error('Stored image or native bytes differ ' + id)
        reports.set(id, r)
    }
}
const missing = [...expected.keys()].filter(id => !reports.has(id))
if (missing.length) throw Error('Missing ' + missing.length + ' stages, starting with ' + missing.slice(0, 4).join(', '))
const data = [...reports.entries()].flatMap(([board, r]) => r.metrics.map(m => ({ ...m, id: board + '/' + m.id })))
const tips = data.flatMap(m => (m.tips ?? []).map((cell, i) => ({ id: m.id + '/' + (i ? 'end' : 'start'), cell })))
function summarize(rows: { id: string; cell: Sample }[]) {
    const worst = (score: (c: Sample) => number) => rows.map(r => ({ id: r.id, value: score(r.cell) }))
        .sort((a, b) => b.value - a.value).slice(0, 5)
    const support = (kind: 'foreground' | 'stroke' | 'fill' | 'hatch') => {
        const values = rows.flatMap(r => r.cell[kind] ? [{ id: r.id, ...r.cell[kind]! }] : [])
        const total = (k: 'sdk' | 'native' | 'both' | 'missing2' | 'extra2' | 'shiftedMissing2') =>
            values.reduce((s, m) => s + m[k], 0)
        const sdk = total('sdk'), native = total('native'), both = total('both')
        return { measured: values.length, nonempty: values.filter(v => v.iou !== null).length, sdk, native,
            iou: sdk + native > both ? both / (sdk + native - both) : null,
            missing2: total('missing2'), extra2: total('extra2'), shiftedMissing2: total('shiftedMissing2'),
            lowestIoU: values.flatMap(v => v.iou === null ? [] : [{ id: v.id, iou: v.iou }])
                .sort((a, b) => a.iou - b.iou).slice(0, 5) }
    }
    return { samples: rows.length, changed: rows.reduce((s, r) => s + r.cell.rgb.changed, 0),
        rgbMAE: worst(c => c.rgb.mae), fillCoreMAE: worst(c => c.sdkFillCore?.mae ?? -1).filter(v => v.value >= 0),
        foreground: support('foreground'), stroke: support('stroke'), fill: support('fill'), hatch: support('hatch') }
}
console.log(JSON.stringify({ source: 'Mounted SDK / local Weft model. Stored file digests verified.',
    mode, stages: reports.size, cells: summarize(data),
    overlappingTipPairs: data.filter(r => r.overlaps).length, tipWindows: summarize(tips) }, null, 2))
