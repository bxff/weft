// A deterministic clipboard item in the SDK’s portable format. The 748
// independent, editable paths approximate a large pasted illustration.
import { b64Vecs, createTLStore, DrawShapeUtil } from 'tldraw'
const shapes = Array.from({ length: 748 }, (_, i) => {
    const path = b64Vecs.encodePoints(Array.from({ length: 16 + i % 42 }, (_, j) => ({
        x: j / 2, y: 4 * Math.sin(i * 0.377 + j / 8), z: 0.33 + Math.sin(i + j) * 0.25,
    })))
    return {
        id: 'shape:pen' + i, index: 'a1' + (1000 + i) + 'x', parentId: 'page:original', typeName: 'shape',
        type: 'draw', x: (i % 34) * 26, y: Math.floor(i / 34) * 16, rotation: 0, meta: {}, isLocked: false, opacity: 1,
        props: { ...DrawShapeUtil.prototype.getDefaultProps(), isComplete: true, isPen: true, segments: [{ type: 'free', path }] },
    }
})
const data = { assets: [], bindings: [], rootShapeIds: shapes.map(s => s.id), shapes, schema: createTLStore().schema.serialize() }
await Bun.write(Bun.stdout, '<div data-tldraw>' + JSON.stringify({ type: 'application/tldraw', kind: 'content', version: 2, data }) + '</div>')
process.exit(0)
