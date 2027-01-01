// Each shared scenario list is partitioned by index modulo the registered
// total. Validate that every index is registered exactly once before CI tests.
import { readdirSync, readFileSync } from 'node:fs'

const directory = new URL('../apps/cli/test/', import.meta.url)
for (const [prefix, register] of [
    ['manual-rollback', 'registerManualRollbackCases'],
    ['paired-update', 'registerPairedUpdateCases'],
]) {
    const files = readdirSync(directory).filter(name =>
        new RegExp('^' + prefix + '(?:-\\d+)?\\.test\\.ts$').test(name))
    const parts = files.map(file => {
        const text = readFileSync(new URL(file, directory), 'utf8')
        const calls = [...text.matchAll(new RegExp('\\b' + register + '\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*\\)', 'g'))]
        if (calls.length !== 1) throw Error(file + ': expected one scenario registration')
        return { part: Number(calls[0][1]), total: Number(calls[0][2]) }
    })
    const total = parts[0]?.total
    if (!Number.isSafeInteger(total) || total < 1 || parts.length !== total ||
        parts.some(p => p.total !== total || p.part < 0 || p.part >= total) ||
        new Set(parts.map(p => p.part)).size !== total) {
        throw Error(prefix + ': missing, duplicate or inconsistent fixture shard registration')
    }
}
