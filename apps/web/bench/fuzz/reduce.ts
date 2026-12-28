import type { Scenario, Step } from './cases'

/** Delta debugging with a fixed budget. The caller reruns a candidate in
 * a fresh session and accepts only a recurrence of the original failure.
 * Never turn an invalid replay or a new exception into a "smaller" case. */
export async function reduceFailure(source: Scenario, matches: (sample: Scenario) => Promise<boolean>, budget = 100) {
    let sample = source
    let attempts = 0
    async function accept(smaller: Scenario) {
        if (attempts >= budget) return false
        attempts++
        if (!await matches(smaller)) return false
        sample = smaller
        return true
    }
    // Delete whole runs first, then individual steps.
    let length = sample.steps.length
    while (length && attempts < budget) {
        for (let i = 0; i + length <= sample.steps.length && attempts < budget;) {
            const steps = sample.steps.slice()
            steps.splice(i, length)
            if (!await accept({ ...sample, steps })) i += length
        }
        length = Math.floor(length / 2)
    }
    // Keep SDK line handles deterministic. Omitting points would allocate
    // random fractional indices when the shape is created.
    for (const key of Object.keys(sample.initial.props)) {
        if (key === 'points' || attempts >= budget) continue
        const props = { ...sample.initial.props }
        delete props[key]
        await accept({ ...sample, initial: { ...sample.initial, props } })
    }
    for (const key of ['rotation', 'x', 'y'] as const) {
        if (sample.initial[key] !== 0) await accept({ ...sample, initial: { ...sample.initial, [key]: 0 } })
    }
    async function replace(i: number, step: Step) {
        const steps = sample.steps.slice()
        steps[i] = step
        return accept({ ...sample, steps })
    }
    for (let i = 0; i < sample.steps.length && attempts < budget; i++) {
        const step = sample.steps[i]!
        if (step.action === 'change') {
            for (const key of Object.keys(step.props)) {
                const current = sample.steps[i]!
                if (current.action !== 'change') break
                const props = { ...current.props }
                delete props[key]
                await replace(i, { ...current, props })
            }
        } else if (step.action === 'move' || step.action === 'resize') {
            for (const key of ['x', 'y'] as const) {
                const current = sample.steps[i]!
                if (current.action !== 'move' && current.action !== 'resize') break
                const neutral = current.action === 'move' ? 0 : 1
                if (current[key] !== neutral) await replace(i, { ...current, [key]: neutral })
            }
        }
    }
    return { sample, attempts }
}
