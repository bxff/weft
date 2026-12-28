import { expect, test } from 'bun:test'
import { generate, kinds, type Scenario } from './cases'
import { reduceFailure } from './reduce'

test('a seed reproduces independently and JSON retains every action', () => {
    const cases = Array.from({ length: 100 }, (_, i) => generate(i, 12))
    expect(new Set(cases.map(s => s.type))).toEqual(new Set(kinds))
    expect(new Set(cases.flatMap(s => s.steps.map(a => a.action)))).toEqual(
        new Set(['change', 'move', 'rotate', 'resize', 'opacity', 'reopen', 'refresh']))
    for (const sample of cases.reverse()) {
        expect(generate(sample.seed, 12)).toEqual(sample)
        expect(JSON.parse(JSON.stringify(sample))).toEqual(sample)
    }
})

test('shrinking retains the failing edit, deterministic handles and original sample', async () => {
    const input: Scenario = { ...generate(147), steps: [
        { action: 'reopen' }, { action: 'change', props: { color: 'blue', scale: 1 } },
        { action: 'resize', x: -1, y: 2 }, { action: 'refresh' },
    ] }
    const original = structuredClone(input)
    const fails = (s: Scenario) => Promise.resolve(s.steps.some(a => a.action === 'resize' && a.x === -1))
    const { sample, attempts } = await reduceFailure(input, fails)
    expect(sample.steps).toEqual([{ action: 'resize', x: -1, y: 1 }])
    expect(sample.initial.props.points).toBeDefined()
    expect(sample.initial.props.points).toEqual(original.initial.props.points)
    expect(input).toEqual(original)
    expect(attempts).toBeLessThan(100)
    expect(await reduceFailure(input, async () => false, 2)).toEqual({ sample: original, attempts: 2 })
})
