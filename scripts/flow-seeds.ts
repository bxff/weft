// Replay one failing flow with WEFT_FLOW_SEED=<seed>. A count alone sweeps
// consecutive cases from zero. Avoid rounding or wrapping a mistyped seed.
export function flowSeeds(defaultCases: number): number[] {
    const value = (name: string, fallback: number) => {
        const raw = process.env[name]
        if (raw == null) return fallback
        if (!/^[0-9]+$/.test(raw)) throw new Error(`${name} must be a decimal integer`)
        return Number(raw)
    }
    const start = value('WEFT_FLOW_SEED', 0)
    const count = value('WEFT_FLOW_CASES', process.env.WEFT_FLOW_SEED == null ? defaultCases : 1)
    if (!Number.isSafeInteger(count) || count < 1 || count > 512 || start + count > 2 ** 32) {
        throw new Error('Use 1 to 512 cases within the unsigned 32-bit seed range')
    }
    return Array.from({ length: count }, (_, i) => start + i)
}
