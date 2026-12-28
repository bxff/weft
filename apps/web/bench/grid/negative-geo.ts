// bun negative-geo.ts RESULTS_DIR ...
// All corruption, including synthetic reload files, stays in a disposable copy.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, mkdirSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { checkPair, verify } from './verify-geo'

const root = mkdtempSync(join(tmpdir(), 'grid-controls-'))
const pair = join(root, 'pair')
const path = (ext: string) => join(pair, 'grid-' + ext)
const report = (ext: string) => JSON.parse(readFileSync(path(ext + '.json'), 'utf8'))
const save = (ext: string, r: unknown) => writeFileSync(path(ext + '.json'), JSON.stringify(r))
const stages = ['initial', 'edited']
const fixtures = process.argv.slice(2).flatMap(d => readdirSync(d, { withFileTypes: true })
    .filter(e => e.isDirectory() && readdirSync(join(d, e.name)).includes('grid-initial.json')).map(e => join(d, e.name)))
const board = (name: string) => {
    const dir = fixtures.find(d => JSON.parse(readFileSync(join(d, 'grid-initial.json'), 'utf8')).name === name)
    assert(dir, 'missing control ' + name)
    return dir
}
const reset = (dir: string) => {
    rmSync(pair, { recursive: true, force: true })
    mkdirSync(pair)
    // Exercise missing and fabricated reloads without copying actual reload evidence.
    for (const f of readdirSync(dir).filter(f => f.startsWith('grid-') && !f.includes('.reload.'))) {
        copyFileSync(join(dir, f), join(pair, f))
    }
}
const syntheticReload = () => {
    for (const s of stages) {
        const { name, stage, state, rmSha256 } = report(s)
        save(s + '.reload', { name, stage, state, rmSha256 })
        copyFileSync(path(s + '.rm'), path(s + '.reload.rm'))
    }
}
let checks = 0
const rejects = (action: () => unknown, pattern?: RegExp) => {
    if (pattern) assert.throws(action, pattern)
    else assert.throws(action)
    checks++
}
try {
    writeFileSync(join(root, '.last-run.json'), JSON.stringify({ status: 'passed', failedTests: [] }))
    const blank = board('geo-none-none-s-0'), ordinary = board('geo-fill-solid-s-0')
    reset(blank)
    checkPair(pair, true)
    rejects(() => checkPair(pair), /stage files/)
    rejects(() => verify([root], true), /incomplete/)
    rejects(() => verify([root, root], true), /duplicate/)
    for (const ext of ['json', 'rm', 'sdk.png', 'model.rgba.gz']) {
        reset(blank)
        rmSync(path('edited.' + ext))
        rejects(() => checkPair(pair, true), /stage files/)
    }
    for (const key of ['rmSha256', 'sdkPngSha256', 'sdkRgbaSha256', 'modelRgbaSha256']) {
        reset(blank)
        save('initial', { ...report('initial'), [key]: '0'.repeat(64) })
        rejects(() => checkPair(pair, true))
    }
    for (const change of [
        (r: any) => r.stage = 'initial', (r: any) => r.schema.kinds.reverse(),
        (r: any) => r.grid.cells[1].resize.x *= -1, (r: any) => r.state.shapes[0].x += 1,
        (r: any) => r.state.shapes[0].props.flipY = !r.state.shapes[0].props.flipY,
        (r: any) => r.state.shapes[1].props.w += 1, (r: any) => r.camera.x++,
        (r: any) => r.strokeCount++, (r: any) => r.metrics[0].cell.foreground.shiftedMissing2++,
        (r: any) => r.metrics[1].cell.rgb.changed++,
    ]) {
        reset(blank)
        const r = report('edited')
        change(r)
        save('edited', r)
        rejects(() => checkPair(pair, true))
    }
    reset(ordinary)
    checkPair(pair, true)
    syntheticReload()
    checkPair(pair)
    const bad = report('edited.reload')
    bad.state.shapes[0].props.flipX = !bad.state.shapes[0].props.flipX
    save('edited.reload', bad)
    rejects(() => checkPair(pair))
    syntheticReload()
    copyFileSync(path('initial.rm'), path('edited.reload.rm'))
    save('edited.reload', { ...report('edited.reload'), rmSha256: report('initial').rmSha256 })
    rejects(() => checkPair(pair), /reload live lines/)
    reset(ordinary)
    const a = report('initial'), b = report('edited')
    copyFileSync(path('initial.model.rgba.gz'), path('edited.model.rgba.gz'))
    save('edited', { ...b, modelRgbaSha256: a.modelRgbaSha256 })
    rejects(() => checkPair(pair, true), /native replay/)
    for (const ext of ['rm', 'sdk.png']) copyFileSync(path('initial.' + ext), path('edited.' + ext))
    save('edited', { ...a, stage: 'edited', state: b.state })
    rejects(() => checkPair(pair, true), /stale signed edit/)
    reset(blank)
    save('initial', { ...report('initial'), name: a.name, grid: a.grid, state: a.state })
    rejects(() => checkPair(pair, true), /SDK visibility/)
    console.log(checks + ' negative controls rejected, including synthetic reload swaps')
} finally {
    rmSync(root, { recursive: true, force: true })
}
process.exit()
