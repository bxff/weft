import { expect, test } from 'bun:test'
import raw from './measurements.json'
import { canCompare, distribution, edits, fromFirstInput, longestStep, rebuildTime, runChanges, scaleFor, strokeChange, visibleStages, type Recording } from './traces'
import { stageHelp } from './stage-help'

const recordings = (raw as Recording[]).map(visibleStages)

test('the clock follows the selected edit, counting replacements even when the stroke count is unchanged', () => {
    for (const rec of recordings.filter(r => r.kind === 'usb' && r.edition)) {
        let prior = rec.page === 'Mako p1' ? 3287 : 4211
        for (const row of rec.rows) {
            expect(row.ink).toBe(prior + row.inkAdded! - row.inkRemoved!)
            expect(row.commits).toBe(1)
            for (const title of ['Browser save', 'Tablet receiver'] as const) {
                const i = rec.sections.findIndex(s => s.title === title)
                const { name, duration } = longestStep(rec, row, title)!
                expect(duration).toBe(Math.max(...row.extra[i]))
                expect(row.extra[i][rec.sections[i].labels.indexOf(name)]).toBe(duration)
            }
            prior = row.ink
        }
        const move = edits(rec)[6]
        expect(move.action).toBe('Move')
        expect(move.ink).toBe(edits(rec)[5].ink)
        expect(move.inkAdded).toBeGreaterThan(0)
        expect(strokeChange(move)).toContain('and added')
        expect(strokeChange(edits(rec)[13])).toContain('picture')
    }
})

test('all measured steps and compared builds have an explanation, including earlier recordings', () => {
    const labels = new Set(recordings.flatMap(r => [...r.lanes, ...r.sections.flatMap(s => s.labels)]))
    expect([...labels].filter(label => !stageHelp[label]?.trim())).toEqual([])
    for (const name of ['Mako p1', 'LIB p47']) {
        const now = recordings.find(r => r.featured === name)!
        const runs = recordings.filter(r => r === now || canCompare(now, r))
        expect(new Set(runs.map(r => r.edition)).size).toBe(runs.length)
        for (const r of runs) expect(runChanges[r.edition!]?.trim()).toBeTruthy()
        const bounds = runs.find(r => r.edition === 'Stroke bounds')!
        expect(rebuildTime(bounds, bounds.rows[0])).toBeGreaterThan(0)
        expect(edits(bounds).map(row => rebuildTime(bounds, row))).toEqual(Array(32).fill(0))
    }
})

test('the worked erase follows the same stroke counts, clock boundaries and overlapping work', () => {
    const run = recordings.find(r => r.name === 'Mako p1 · Packed samples')!
    const rows = edits(run)
    const erase = rows[12]
    expect(erase.action).toBe('Erase')
    expect(strokeChange(erase)).toBe('Weft removed 1 stroke.')
    expect(longestStep(run, erase, 'Browser save')).toEqual({ name: 'Project edits', duration: 17 })
    expect([rows[11].ink, erase.ink, rows[11].file - erase.file, erase.up]).toEqual([3339, 3338, 488, 2197])
    expect(erase.total).toBeCloseTo(112.6, 1)
    expect(fromFirstInput(erase)).toBeCloseTo(185.4, 1)
    const read = (name: string) => {
        const i = run.sections.findIndex(s => s.title === name)
        return Object.fromEntries(run.sections[i].labels.map((label, j) => [label, erase.extra[i][j]]))
    }
    const browser = read('Browser save')
    expect(browser['Project edits']).toBe(17)
    expect(Object.values(browser).reduce((a,b) => a + b, 0)).toBeCloseTo(50.6, 1)
    expect(erase.ms[0] + erase.ms[1]).toBeCloseTo(57.2, 1)
    expect(erase.total + read('After D-Bus')['Signal to receipt']).toBeCloseTo(138.1, 1)
    const worker = read('Overlapping tablet work')
    expect(worker['Prepare file on worker']).toBeCloseTo(16.6, 1)
    expect(worker['Join file worker']).toBeCloseTo(.08, 2)
})

test('every plotted interval is accounted for once, without adding the input time or receipt', () => {
    for (const rec of recordings) {
        const rows = edits(rec)
        const scale = scaleFor(rows)
        expect(rows.length).toBeGreaterThan(0)
        for (const row of rows) {
            expect(row.ms.length).toBe(rec.lanes.length)
            expect(row.ms.every(x => x >= 0)).toBe(true)
            expect(Math.abs(row.total - row.ms.reduce((a,b) => a + b, 0))).toBeLessThan(.005)
            expect(row.total).toBeLessThanOrEqual(scale)
            expect(row.extra.map(s => s.length)).toEqual(rec.sections.map(s => s.labels.length))
        }
    }
    const book = recordings.find(rec => rec.page === 'LIB p47' && rec.kind === 'usb' && rec.edition === 'Shared builder')!
    const move = edits(book)[22]
    expect(move.action).toBe('Move')
    expect(move.lead).toBeCloseTo(195.7, 1)
    expect(move.total).toBeCloseTo(454.7, 1)
    expect(fromFirstInput(move)).toBeCloseTo(650.4, 1)
    expect(distribution(edits(book).map(r => r.total)).p95).toBeCloseTo(622.5, 1)
})

test('match the same sequence and endpoint on the same page, keeping isolated reconstruction separate', () => {
    for (const page of ['Mako p1', 'LIB p47']) {
        const current = recordings.find(r => r.featured === page)!
        const past = recordings.filter(r => canCompare(current, r))
        expect(past.map(r => r.edition).sort()).toContain('Initial run')
        expect(edits(current)).toHaveLength(32)
        expect(current.seed).toBe(true)
        expect(current.rows[0].action).toBe('Initial paste')
        for (const rec of [current, ...past]) {
            const labels = rec.sections.flatMap(s => s.labels)
            for (const label of ['Build native page', 'Check current files', 'Publish replacements',
                'Certify installation', 'Signal to receipt', 'Check outbox', 'Await response']) expect(labels).toContain(label)
        }
        const runs = recordings.filter(r => r.kind === 'rebuild' && r.page === page)
        expect(runs).toHaveLength(4)
        expect(canCompare(runs[2], runs[3])).toBe(true)
        expect(canCompare(runs[0], runs[1])).toBe(true)
        expect(canCompare(current, runs[0])).toBe(false)
        const commands = edits(current).map(r => r.action)
        for (const r of runs) expect(edits(r).map(e => e.action)).toEqual([...commands, ...commands])
        const prior = past[0]
        expect(canCompare(current, { ...prior, page: 'different' })).toBe(false)
        expect(canCompare(current, { ...prior, rows: prior.rows.slice(0, -1) })).toBe(false)
        expect(canCompare(current, { ...prior, rows: prior.rows.slice().reverse() })).toBe(false)
    }
})

test('percentiles use complete observations, with nearest rank for p95', () => {
    expect(distribution([1, 4, 2, 3])).toEqual({ mean: 2.5, median: 2.5, p95: 4, max: 4 })
    expect(distribution(Array.from({ length: 32 }, (_, i) => 32 - i)).p95).toBe(31)
})

test('the outbox delay and the response delay remain visible for the same command', () => {
    const runs = recordings.filter(r => r.page === 'LIB p47' && r.kind === 'usb')
    for (const [edition, outbox, reply] of [
        ['After reuse', 2.8, 204.1], ['Shared builder', 2.8, 201.2], ['Parallel write', 190.6, 4.6],
    ] as const) {
        const run = runs.find(r => r.edition === edition)!
        const row = edits(run)[14]
        expect(row.action).toBe('Type text')
        const index = run.sections.findIndex(s => s.title === 'Browser upload')
        const labels = run.sections[index].labels
        expect(row.extra[index][labels.indexOf('Check outbox')]).toBe(outbox)
        expect(row.extra[index][labels.indexOf('Await response')]).toBe(reply)
    }
})

test('browser display work is counted once within each wait, and key updates are counts', () => {
    const runs = recordings.filter(r => r.sections.some(s => s.title === 'What ran during a wait'))
    const initial = runs.find(r => r.page === 'LIB p47' && r.edition === 'One index')!
    const keys = edits(initial).map((row, i) => row.rekeys === 926 ? i + 1 : 0).filter(Boolean)
    expect(keys).toEqual([1, 2, 3, 4, 6, 17, 18, 19, 20, 22])
    const layer = runs.find(r => r.page === 'LIB p47' && r.edition === 'Layer order')!
    expect(edits(layer).flatMap((row, i) => row.rekeys ? [[i + 1, row.rekeys]] : [])).toEqual([[5, 340], [21, 687]])
    for (const run of runs) {
        const i = run.sections.findIndex(s => s.title === 'What ran during a wait')
        for (const row of run.rows) {
            const [lock, lockWork, checks, overlap, text, paint, bounds] = row.extra[i]
            expect(Number.isInteger(row.rekeys) && row.rekeys! >= 0).toBe(true)
            expect(lockWork).toBeLessThanOrEqual(lock)
            expect(overlap).toBeLessThanOrEqual(checks)
            expect(overlap).toBeGreaterThanOrEqual(Math.max(text, paint, bounds))
            expect(overlap).toBeLessThanOrEqual(text + paint + bounds + 0.2)
        }
        if (run === initial) {
            expect(edits(run)[31].extra[i].slice(2, 7)).toEqual([106.2, 90.9, 38.9, 49.8, 2.2])
        }
    }
})

test('private file writes can overlap both checks and recovery without shortening either interval', () => {
    const runs = recordings.filter(r => r.sections.some(s => s.title === 'Which tablet writes overlap?'))
    expect(runs.some(r => r.page === 'LIB p47')).toBe(true)
    expect(runs.some(r => r.page === 'Mako p1')).toBe(true)
    for (const run of runs) {
        const i = run.sections.findIndex(s => s.title === 'Which tablet writes overlap?')
        for (const row of run.rows) {
            const [elapsed, write, flush, check, recover, overlapCheck, overlapFlush] = row.extra[i]
            expect(elapsed).toBeLessThanOrEqual(row.total)
            expect(elapsed + .002).toBeGreaterThanOrEqual(Math.max(write + flush, check + recover))
            expect(overlapCheck).toBeLessThanOrEqual(check)
            expect(overlapFlush).toBeLessThanOrEqual(Math.min(flush, recover))
            expect(overlapFlush + overlapCheck).toBeLessThanOrEqual(elapsed + .002)
        }
    }
    const first = runs.find(r => r.page === 'LIB p47' && r.edition === 'Layer edits')!
    const i = first.sections.findIndex(s => s.title === 'Which tablet writes overlap?')
    const median = (k: number) => distribution(edits(first).map(r => r.extra[i][k])).median
    expect(median(0)).toBeCloseTo(56.9, 1)
    expect(median(6)).toBeCloseTo(30.9, 1)
})
