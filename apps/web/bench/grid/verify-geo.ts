// bun verify-geo.ts [--captures-only] RESULTS_DIR ... > evidence.json
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { gunzipSync } from 'node:zlib'
import type { Editor, TLGeoShape } from 'tldraw'
import { crdtIdKey, RmDocument } from '../../../../packages/rm-format/src/index'
import { rasterizePaperProInk, readViewerInkArgb } from '../../../../packages/rm-ink/src/paper-pro'
import { RM_SCALE } from '../../../../packages/rm-ink/src/pen'
import { boards, layout, measure, styles } from '../../../../e2e/paint-grid'

const { Box, DEFAULT_THEME, GeoShapeGeoStyle, GeoShapeUtil, Mat, Vec } =
    createRequire(join(import.meta.dir, '../../../../apps/web/package.json'))('tldraw') as typeof import('tldraw')
const { decode } = createRequire(join(import.meta.dir, '../../../../apps/cli/package.json'))('fast-png') as
    typeof import('../../../../apps/cli/node_modules/fast-png/lib/index')
const hash = (bytes: Uint8Array | Uint8ClampedArray | string) => createHash('sha256').update(bytes).digest('hex')
const { heads, ...options } = styles
const kinds = [...GeoShapeGeoStyle.values]
const { red, blue, solid } = DEFAULT_THEME.colors.light
const palette = { back: red.fill, stroke: blue.solid, semi: solid, solid: blue.semi, fill: blue.fill,
    'lined-fill': blue.linedFill, pattern: blue.pattern }
const util = new GeoShapeUtil({ getCurrentTheme: () => DEFAULT_THEME, getColorMode: () => 'light' } as Editor)
const plan = new Map(boards('geo-all').map(b => [b.name, layout(b)]))
assert.equal(plan.size, 480)
assert.equal(new Set(kinds).size, 20)
type Grid = ReturnType<typeof layout>
type Stage = 'initial' | 'edited'
const stages = ['initial', 'edited'] as const

// Editor.resizeShape pivots around the world geometry bounds, which are
// asymmetric for e.g. cloud and triangle. rotateShapesBy uses the cell center.
function checkShape(c: Grid['cells'][number], i: number, stage: Stage, s: TLGeoShape) {
    assert(c.type === 'geo')
    const { id, rotation: a, dx, dy } = c
    const start = new Vec(-dx / 2, -dy / 2).rot(a).add(c)
    const props = { ...util.getDefaultProps(), ...c.props, geo: kinds[i]! }
    const { x, y, rotation, props: { w, h, ...other }, ...base } = s
    assert.deepEqual(base, { id, type: 'geo', opacity: 1 })
    assert([x, y, rotation, w, h].every(Number.isFinite), 'non-numeric pose')
    const edited = stage === 'edited'
    const { x: sx, y: sy } = edited ? c.resize : { x: 1, y: 1 }
    const { w: _, h: __, ...expected } = props
    assert.deepEqual(other, { ...expected, flipX: props.flipX !== (sx < 0), flipY: props.flipY !== (sy < 0) })
    assert(Math.abs(w - dx * Math.abs(sx)) < 1e-8 && Math.abs(h - dy * Math.abs(sy)) < 1e-8, id + ' dimensions')
    const delta = rotation - a - (edited ? c.delta : 0)
    assert(Math.hypot(1 - Math.cos(delta), Math.sin(delta)) < 1e-8, id + ' rotation')
    let point = start
    if (edited) {
        const shape = { id, type: 'geo', props } as TLGeoShape
        const pivot = Box.FromPoints(Mat.Translate(start.x, start.y).rotate(a)
            .applyToPoints(util.getGeometry(shape).boundsVertices)).center
        point = Vec.RotWith(start, pivot, -a).sub(pivot).mulV(c.resize).rot(a).add(pivot)
            .add(new Vec(Math.min(0, dx * sx), Math.min(0, dy * sy)).rot(a)).rotWith(c, c.delta)
    }
    assert(Math.hypot(x - point.x, y - point.y) < 1e-8, id + ' position')
}

function read(bytes: Buffer) {
    const doc = RmDocument.parse(bytes, { strictFraming: true })
    assert.equal(hash(doc.serialize()), hash(bytes), 'native round-trip')
    const colors = new Map(doc.blocks.flatMap(b => b.type === 'sceneLineItem'
        ? [[crdtIdKey(b.itemId), readViewerInkArgb(b.extraValueData)] as const] : []))
    return [...doc.tree().walk()].flatMap(([id, line]) => {
        if (line.kind !== 'line') return []
        const argb = colors.get(crdtIdKey(id))
        assert(argb !== undefined)
        return [{ id, line, argb }]
    })
}

const suffixes = ['json', 'rm', 'model.rgba.gz', 'sdk.png']
function checkStage(dir: string, stage: Stage, name: string, grid: Grid, capturesOnly: boolean) {
    const digests: Record<string, string> = {}
    const file = (ext: string) => {
        const bytes = readFileSync(join(dir, 'grid-' + stage + '.' + ext))
        digests[ext] = hash(bytes)
        return bytes
    }
    const r = JSON.parse(file('json').toString())
    const z = 1.25, width = grid.box.w * z, height = grid.box.h * z
    // The fixed viewport and rounded clip in projection.ts retain a half-pixel Y offset.
    const camera = { width, height, x: Math.floor(-grid.box.left * z), y: -grid.box.top * z, scale: z * RM_SCALE }
    assert.equal(r.comparison, 'mounted SDK / Weft Paper Pro model')
    assert.equal(r.name, name)
    assert.equal(r.stage, stage)
    assert.deepEqual(r.schema, { kinds, geo: options, arrow: options, start: heads, end: heads, routes: ['arc', 'elbow'] })
    assert.deepEqual(r.grid, grid)
    assert.deepEqual(r.state.palette, palette)
    assert.equal(r.state.shapes.length, grid.cells.length)
    grid.cells.forEach((c, i) => checkShape(c, i, stage, r.state.shapes[i]))
    assert.deepEqual([r.width, r.height, r.z, r.camera], [width, height, z, camera])
    const bytes = file('rm'), png = file('sdk.png')
    assert.equal(r.rmSha256, digests.rm, 'native hash')
    assert.equal(r.sdkPngSha256, digests['sdk.png'], 'screenshot hash')
    const strokes = read(bytes)
    assert.equal(r.strokeCount, strokes.length)
    const raw = decode(png)
    assert.deepEqual([raw.width, raw.height, raw.depth], [width, height, 8])
    assert(raw.channels === 3 || raw.channels === 4)
    const sdk = new Uint8Array(width * height * 4)
    for (let i = 0, k = 0; i < sdk.length; i += 4, k += raw.channels) {
        sdk[i] = raw.data[k]!
        sdk[i + 1] = raw.data[k + 1]!
        sdk[i + 2] = raw.data[k + 2]!
        sdk[i + 3] = raw.channels === 4 ? raw.data[k + 3]! : 255
    }
    assert.equal(hash(sdk), r.sdkRgbaSha256, 'decoded screenshot')
    const saved = gunzipSync(file('model.rgba.gz'), { maxOutputLength: sdk.length })
    assert.equal(hash(saved), r.modelRgbaSha256, 'saved model')
    const native = rasterizePaperProInk(strokes, camera)
    assert.equal(hash(native), r.modelRgbaSha256, 'native replay')
    assert.equal(r.metrics.length, grid.cells.length)
    let control = 0, visible = 0
    for (const [i, c] of grid.cells.entries()) {
        const x = i % grid.cols, y = Math.floor(i / grid.cols), w = width / grid.cols, h = height / grid.rows
        const rect = { x0: x * w, x1: (x + 1) * w, y0: y * h, y1: (y + 1) * h }
        const cell = measure({ sdk, native, width, height }, rect, palette, c.props.fill)
        const f = cell.foreground
        const ink = c.props.dash !== 'none' || c.props.fill !== 'none'
        assert.equal(f.sdkOnRim + f.nativeOnRim, 0, 'clipped')
        assert.equal(!!f.sdk, ink, 'SDK visibility')
        assert.equal(!!f.native, ink, 'native visibility')
        if (ink) assert(f.both > 0, 'disjoint')
        assert.deepEqual(r.metrics[i], { id: c.id, cell })
        visible += Number(ink)
        control += f.shiftedMissing2 - f.missing2
    }
    if (visible) assert(control > 0, 'shift negative control')
    else {
        assert.equal(strokes.length, 1, 'expected only the red background')
        assert.equal(hash(sdk), hash(Buffer.alloc(sdk.length, Buffer.from(red.fill.slice(1) + 'ff', 'hex'))), 'blank SDK')
    }
    if (!capturesOnly) {
        const reload = JSON.parse(file('reload.json').toString())
        const bytes = file('reload.rm')
        assert.deepEqual(reload, { name, stage, state: r.state, rmSha256: hash(bytes) })
        assert(isDeepStrictEqual(read(bytes), strokes), 'reload live lines')
    }
    return { name, stage, digests, visible, model: r.modelRgbaSha256 }
}

export function checkPair(dir: string, capturesOnly = false) {
    const files = capturesOnly ? suffixes : [...suffixes, 'reload.json', 'reload.rm']
    assert.deepEqual(readdirSync(dir).filter(f => f.startsWith('grid-')).sort(),
        stages.flatMap(s => files.map(f => 'grid-' + s + '.' + f)).sort(), 'missing or unexpected stage files')
    const { name } = JSON.parse(readFileSync(join(dir, 'grid-initial.json'), 'utf8'))
    const grid = plan.get(name)
    assert(grid, 'unexpected board ' + name)
    const pair = stages.map(stage => checkStage(dir, stage, name, grid, capturesOnly))
    if (pair[0]!.visible) assert.notEqual(pair[0]!.model, pair[1]!.model, 'stale signed edit')
    return pair
}

export function verify(dirs: string[], capturesOnly = false) {
    const found = new Map<string, ReturnType<typeof checkPair>>()
    for (const root of dirs) {
        assert.deepEqual(JSON.parse(readFileSync(join(root, '.last-run.json'), 'utf8')), { status: 'passed', failedTests: [] })
        const entries = readdirSync(root, { recursive: true, encoding: 'utf8' })
        const results = new Set(entries.filter(f => /(^|\/)grid-/.test(f)).map(dirname))
        assert(results.size, 'empty input')
        for (const rel of results) {
            const pair = checkPair(join(root, rel), capturesOnly)
            const { name } = pair[0]!
            assert(!found.has(name), 'duplicate board ' + name)
            found.set(name, pair)
            if (found.size % 40 === 0) console.error('Checked', found.size, 'boards')
        }
    }
    assert.equal(found.size, plan.size, 'incomplete geo-all plan')
    const stages = [...plan.keys()].flatMap(name => found.get(name)!)
    return { source: 'mounted SDK / local Weft model', reloads: capturesOnly ? 'not saved' : 'checked',
        boards: found.size, stages: stages.length, cells: stages.length * kinds.length,
        sha256: hash(JSON.stringify(stages)), evidence: stages }
}
if (import.meta.main) {
    const args = process.argv.slice(2)
    const legacy = args[0] === '--captures-only'
    const result = verify(args.slice(Number(legacy)), legacy)
    const expected = process.env.WEFT_GEO_EVIDENCE_SHA256
    if (expected !== undefined) assert.equal(result.sha256, expected, 'evidence drift')
    console.log(JSON.stringify(result, null, 2))
    process.exit()
}
