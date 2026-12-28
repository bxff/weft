// Run as a separate Bun process. Each scenario creates a synthetic journal
// and editor. It never opens a user library or connects to a tablet.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { generate, kinds, type Scenario } from './fuzz/cases'
import { reduceFailure } from './fuzz/reduce'
import { exercise, Failure } from './fuzz/session'

function numberOption(text: string, low: number, high: number) {
    assert(/^\d+$/.test(text), 'Expected a decimal integer')
    const n = Number(text)
    assert(Number.isSafeInteger(n) && n >= low && n <= high, 'Out-of-range option')
    return n
}

async function readCase(path: string): Promise<Scenario> {
    const file = Bun.file(path)
    assert(file.size <= 1024 * 1024, 'Replay is larger than 1 MiB')
    const sample = await file.json()
    const record = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v)
    assert(sample?.format === 1 && Number.isInteger(sample.seed) && sample.seed >= 0 &&
        sample.seed <= 0xffffffff && kinds.includes(sample.type), 'Invalid replay header')
    assert(record(sample.initial?.props) && [sample.initial.x, sample.initial.y, sample.initial.rotation].every(Number.isFinite))
    assert(Array.isArray(sample.steps) && sample.steps.length <= 64)
    for (const step of sample.steps) {
        switch (step?.action) {
            case 'move': case 'resize':
                assert([step.x, step.y].every(Number.isFinite))
                break
            case 'rotate': assert(Number.isFinite(step.angle)); break
            case 'opacity': assert(Number.isFinite(step.opacity) && step.opacity >= 0 && step.opacity <= 1); break
            case 'change': assert(record(step.props)); break
            case 'refresh': case 'reopen': break
            default: throw Error('Invalid replay action')
        }
    }
    // Remaining shape and property validation belongs to the SDK.
    return sample
}

async function trial(sample: Scenario) {
    try {
        return await exercise(sample)
    } catch (error) {
        if (!(error instanceof Failure)) throw error
        return error
    }
}

async function main() {
    const { values } = parseArgs({
        options: {
            seed: { type: 'string' }, count: { type: 'string' }, steps: { type: 'string' },
            replay: { type: 'string' }, out: { type: 'string' },
        },
    })
    const first = numberOption(values.seed ?? '0', 0, 0xffffffff)
    const count = numberOption(values.count ?? '100', 1, Math.min(100000, 0x100000000 - first))
    const steps = numberOption(values.steps ?? '8', 0, 64)
    assert(values.replay !== '' && values.out !== '', 'Expected a file path')
    assert(!values.replay || !values.seed && !values.count && !values.steps, 'Replay takes no generator options')
    const replay = values.replay ? await readCase(values.replay) : undefined
    const totals = { histories: 0, reopens: 0, refreshes: 0, strokes: 0 }
    const types = Object.fromEntries(kinds.map(kind => [kind, 0]))
    // The store only needs an event target. Never schedule painting in the
    // headless process. The Playwright suite separately exercises frames.
    Object.assign(globalThis, {
        window: globalThis, devicePixelRatio: 1, requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    })
    console.debug = () => {}
    for (let i = 0; i < (replay ? 1 : count); i++) {
        const sample = replay ?? generate(first + i, steps)
        const result = await trial(sample)
        if (result instanceof Failure) {
            const matches = async (candidate: Scenario) => {
                const next = await trial(candidate)
                return next instanceof Failure && next.message === result.message
            }
            // A capacity refusal can take a full page of tombstones to
            // reproduce. Report the exact failing input once. Never turn a
            // refusal into a pass or shrink it by discarding real history.
            const capacity = result.detail instanceof RangeError &&
                /^(This edit could exceed the native page (size|history) limit|Too many native marks to edit this page)\./.test(result.detail.message)
            const repeatable = capacity ? null : await matches(sample)
            const reduced = repeatable ? await reduceFailure(sample, matches) : { sample, attempts: 0 }
            console.error(JSON.stringify({ seed: sample.seed, index: result.index, reason: result.message,
                ...(capacity && { reductionSkipped: 'native-capacity' }),
                repeatable, attempts: reduced.attempts, before: sample.steps.length, after: reduced.sample.steps.length }))
            const json = JSON.stringify(reduced.sample, null, 2) + '\n'
            if (values.out) writeFileSync(values.out, json, { flag: 'wx' })
            else await Bun.write(Bun.stdout, json)
            console.error(result.detail)
            return 1
        }
        types[sample.type] = types[sample.type]! + 1
        for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += result[key]
    }
    console.log(JSON.stringify({ first: replay?.seed ?? first, cases: replay ? 1 : count, types, ...totals }))
    return 0
}

if (import.meta.main) process.exit(await main())
