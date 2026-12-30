// A deterministic clipboard item in the SDK’s portable format. The 748
// independent, editable paths approximate a large pasted illustration.
import { b64Vecs, createTLStore, DrawShapeUtil } from 'tldraw'

// Exercise the other brush, too. A regular pressure trace alone misses
// the simulated pressure, per-stroke scale and resampling used on resize.
const mouse = process.argv.includes('--mouse')
let seed = 0x184a0
function jitter() {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    return (seed >>> 0) / 2 ** 32 - 0.5
}

const shapes = Array.from({ length: 748 }, (_, i) => {
    const length = mouse ? 16 + i % 48 : 16 + i % 42
    const path = b64Vecs.encodePoints(Array.from({ length }, (_, j) => ({
        x: j / 2 + (mouse ? jitter() : 0),
        y: 4 * Math.sin(i * 0.377 + j / 8) + (mouse ? jitter() : 0),
        z: mouse ? 0.5 : 0.33 + Math.sin(i + j) * 0.25,
    })))
    const dx = mouse ? jitter() : 0, dy = mouse ? jitter() : 0
    return {
        id: 'shape:pen' + i, index: 'a1' + (1000 + i) + 'x', parentId: 'page:original', typeName: 'shape',
        type: 'draw', x: (i % 34) * 26 + dx, y: Math.floor(i / 34) * 16 + dy, rotation: 0, meta: {}, isLocked: false, opacity: 1,
        props: {
            ...DrawShapeUtil.prototype.getDefaultProps(), isComplete: true, isPen: !mouse,
            ...(mouse ? { scale: 0.55 + jitter() * 0.4, color: i % 5 ? 'black' : 'blue' } : {}),
            segments: [{ type: 'free', path }],
        },
    }
})
const data = { assets: [], bindings: [], rootShapeIds: shapes.map(s => s.id), shapes, schema: createTLStore().schema.serialize() }
await Bun.write(Bun.stdout, '<div data-tldraw>' + JSON.stringify({ type: 'application/tldraw', kind: 'content', version: 2, data }) + '</div>')
process.exit(0)
