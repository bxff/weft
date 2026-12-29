// Count serialized native lines, including backing paint. One separate
// document per case. Browser measurements live in e2e/compact-fills.spec.ts.
import assert from 'node:assert/strict'
import {
    ArrowShapeArrowheadEndStyle, ArrowShapeUtil, b64Vecs, DefaultDashStyle, DefaultFillStyle,
    DrawShapeUtil, GeoShapeGeoStyle, GeoShapeUtil, LineShapeUtil, Mat, NoteShapeUtil,
} from 'tldraw'
import { RmDocument } from '@weft/rm-format'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'
import { createHeadlessProjector, type ProjectableObject } from '../src/lib/tldraw/headless-projection'
import { projectionRevision } from '../src/lib/tldraw/shape-projection'

const authorUuid = 'c8050a7c-9999-4999-a999-000000000001'
const project = createHeadlessProjector(() => { throw Error('Unexpected label') })
const origin = { id: 'shape:sample', x: 0, y: 0, rotation: 0 }

function measure(input: ProjectableObject, revision?: string) {
    const { parts, renderRevision } = project(input, revision)
    if (revision) assert.equal(renderRevision, revision)
    const doc = RmDocument.empty(authorUuid)
    const { id: shapeId, type, props, x, y, rotation } = input
    const kind = type === 'draw' ? 'draw-native' : type
    applyOps(doc, { shapes: [] }, [{ type: 'upsert-shape', parts, shape: {
        shapeId, x, y, rotation, kind, props, renderRevision, version: { ts: 1, actor: authorUuid },
    } }], { authorUuid })
    const bytes = doc.serialize()
    const lines = [...RmDocument.parse(bytes, { strictFraming: true }).tree().walk()]
        .flatMap(([, item]) => item.kind === 'line' ? [item] : [])
    return { count: lines.length, points: lines.reduce((n, line) => n + line.points.length, 0), bytes: bytes.length }
}

function compare(type: ProjectableObject['type'], props: object, name: string) {
    const input = { ...origin, type, props }
    const old = measure(input, projectionRevision(type, Mat.Translate(0, 0), props, undefined, 'separate'))
    const now = measure(input)
    assert.equal(now.points, old.points, name)
    assert(now.count <= old.count && now.bytes <= old.bytes, name)
    console.log([name, old.count, now.count, now.points, old.bytes, now.bytes].join('\t'))
}

console.log('case\told lines\tnew lines\tpoints\told bytes\tnew bytes')
const base = { ...GeoShapeUtil.prototype.getDefaultProps(), w: 200, h: 200, color: 'black', dash: 'none' }
for (const geo of GeoShapeGeoStyle.values) compare('geo', { ...base, geo, fill: 'fill' }, geo)
for (const fill of DefaultFillStyle.values) compare('geo', { ...base, geo: 'rectangle', fill }, 'rect-' + fill)
for (const head of ArrowShapeArrowheadEndStyle.values) for (const fill of ['fill', 'pattern']) {
    compare('arrow', { ...ArrowShapeUtil.prototype.getDefaultProps(), arrowheadEnd: head, arrowheadStart: head,
        start: { x: 0, y: 5 }, end: { x: 200, y: 0 }, fill, dash: 'solid' }, 'arrow-' + head + '-' + fill)
}
const path = b64Vecs.encodePoints(Array.from({ length: 501 }, (_, i) => ({
    x: 200 * Math.cos(i * Math.PI / 250), y: 135 * Math.sin(i * Math.PI / 250), z: 0.5 + 0.15 * Math.cos(i / 8),
})))
for (const dash of DefaultDashStyle.values) {
    const points = {
        a1: { id: 'a1', index: 'a1', x: 0, y: 0 }, a2: { id: 'a2', index: 'a2', x: 200, y: 200 },
        a3: { id: 'a3', index: 'a3', x: 400, y: 0 },
    }
    compare('line', { ...LineShapeUtil.prototype.getDefaultProps(), spline: 'line', points, dash }, 'line-' + dash)
    for (const fill of ['none', 'fill', 'pattern']) {
        compare('draw', { ...DrawShapeUtil.prototype.getDefaultProps(), dash, fill, isClosed: true,
            isComplete: true, segments: [{ type: 'free', path }] }, 'draw-' + dash + '-' + fill)
    }
}
compare('note', NoteShapeUtil.prototype.getDefaultProps(), 'note')
// The SDK keeps timers open in Bun.
process.exit(0)
