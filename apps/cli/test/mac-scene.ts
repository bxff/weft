import { randomUUID } from 'node:crypto'
import { END_MARKER, Pen, PenColor, RmDocument, type Line } from '../../../packages/rm-format/src'
import { polylineToPoints } from '../../../packages/rm-ink/src/points'
import { applyOps } from '../../../packages/sync-engine/src/apply-ops'

export const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64')
export const otherPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC', 'base64')

export function stroke(n: number): Line {
    const x = -650 + (n % 50) * 26
    const y = 90 + Math.floor(n / 50) * 32
    return {
        kind: 'line', tool: Pen.FINELINER_2, color: PenColor.BLUE,
        points: polylineToPoints([
            { x, y }, { x: x + 2, y: y + 6 }, { x: x + 4, y: y + 7 }, { x: x + 6, y: y + 8 },
            { x: x + 9, y: y + 7 }, ...n % 2 ? [{ x: x + 11, y: y + 4 }] : [],
        ], { width: 14 }),
        timestamp: END_MARKER, moveId: null, thicknessScale: 1, startingLength: 0,
    }
}

// A native image registration and its placement share a single asset.
// Both writers allocate their next author in the same local slot.
export function scene(lines = 2, extra = 1, photo = true) {
    const authorUuid = randomUUID(), assetUuid = randomUUID()
    const name = assetUuid + '.png'
    const doc = RmDocument.empty(authorUuid)
    if (photo) applyOps(doc, { shapes: [] }, [{
        type: 'insert-image', assetUuid, filename: name,
        vertices: [0, 0, 0, 0, 120, 0, 1, 0, 120, 90, 1, 1, 0, 90, 0, 1],
    }], { authorUuid })
    const marks = doc.appendLines(Array.from({ length: lines }, (_, i) => stroke(i)), { authorUuid })
    const base = Buffer.from(doc.serialize())
    const local = RmDocument.parse(base)
    const writer = randomUUID()
    local.appendLines(Array.from({ length: extra - 1 }, (_, i) => stroke(lines + i)), { authorUuid: writer })
    const shapes = { shapes: [] }
    applyOps(local, shapes, [{
        type: 'upsert-shape',
        shape: { shapeId: 'shape:label', kind: 'text', x: 5, y: 5, rotation: 0,
            props: { richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'I' }] }] } },
            renderRevision: 'I', version: { ts: 1, actor: 'a' } },
        parts: [{ partKey: 'glyph:0', strokes: [{ points: stroke(100).points, color: 'black' }] }],
    }], { authorUuid: writer })
    const next = Buffer.from(local.serialize())
    const remote = RmDocument.parse(base)
    const tablet = randomUUID()
    remote.appendLine(stroke(-19), { authorUuid: tablet })
    return { base, next, local, remote, writer, tablet, authorUuid, marks, name,
        overlay: Buffer.from(JSON.stringify(shapes)).toString('base64') }
}

// Replacing a label in one unsent draft leaves its first set of
// placements in the file. The final glyphs can still point back to them.
export function redrawnLabel(base: Buffer) {
    const local = RmDocument.parse(base)
    const writer = randomUUID()
    const shapes = { shapes: [] }
    function write(text: string, sizes: number[], revision: number) {
        let n = 0
        applyOps(local, shapes, [{
            type: 'upsert-shape',
            shape: { shapeId: 'shape:label', kind: 'text', x: -408, y: 2190, rotation: 0,
                props: { richText: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } },
                renderRevision: text, version: { ts: revision, actor: 'a' } },
            parts: sizes.map((size, i) => ({
                partKey: 'glyph:' + i,
                strokes: Array.from({ length: size }, () => ({ points: stroke(revision * 50 + n++).points.map(p => ({ ...p, y: p.y + 2600 })), color: 'black' as const })),
            })),
        }], { authorUuid: writer })
    }
    write('OLD', [7, 7, 7], 1)
    write('Hello', [5, 5, 2, 2, 2], 2)
    return { next: Buffer.from(local.serialize()), overlay: Buffer.from(JSON.stringify(shapes)).toString('base64'), writer }
}
