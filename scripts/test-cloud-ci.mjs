#!/usr/bin/env node
/** Trusted local cloud suite. Public hosted and deployment jobs remain unchanged. */
import { readdirSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { availableParallelism } from 'node:os'
import { spawn } from 'node:child_process'
import { balance } from './cloud-ci-lanes.mjs'

const root = resolve(import.meta.dirname, '..')
const workers = Number(process.env.WEFT_CLOUD_TEST_WORKERS ?? Math.min(3, availableParallelism()))
const results = process.env.WEFT_CLOUD_TEST_RESULTS ? resolve(process.env.WEFT_CLOUD_TEST_RESULTS) : undefined
if (results) mkdirSync(results, { recursive: true })
function discover(dir) {
    return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
        const path = dir + '/' + entry.name
        if (entry.isDirectory() && !['node_modules', '.git', 'dist', 'build'].includes(entry.name)) return discover(path)
        return entry.isFile() && /(?:[._](?:test|spec))\.[cm]?[jt]sx?$/.test(entry.name) ? [path] : []
    })
}
const lanes = balance(discover('apps/cloud'), workers)
console.log(lanes.map(({ files, estimate }) => ({ files, estimate })))
const children = []
let cancelled = false
function stop() {
    cancelled = true
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
try {
    const status = await Promise.all(lanes.map(({ files }, index) => new Promise(resolve => {
        const args = ['test', '--timeout', '180000', ...(results ? ['--reporter=junit',
            '--reporter-outfile=' + join(results, 'lane-' + (index + 1) + '.xml')] : []), ...files]
        const child = spawn('bun', args, {
            cwd: root, env: { ...process.env, WEFT_TEST_REUSE_PG: '1' }, stdio: 'inherit',
        })
        children.push(child)
        child.once('error', error => { console.error(error); resolve(1) })
        child.once('exit', code => resolve(code === 0 ? 0 : 1))
    })))
    process.exitCode = cancelled || status.some(code => code !== 0) ? 1 : 0
} finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
}
