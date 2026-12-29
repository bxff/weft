import { imageCorners } from './codec.js'

type Point = { x: number; y: number }

/** Reconstruct the editable rectangle using the tablet's UV-labelled
 * diagonal midpoint and edge lengths. Use positive editor extents and
 * represent a reflected native basis with the corresponding flips. */
export function imageRectangle(v: readonly number[], indices: readonly number[]) {
    const corners = imageCorners(v, indices)
    if (!corners) return
    const a = corners[0] * 4, b = corners[1] * 4, c = corners[2] * 4
    const flipX = corners[1] === 0 || corners[2] === 0
    const x = (v[b]! - v[a]!) * (flipX ? -1 : 1)
    const y = (v[b + 1]! - v[a + 1]!) * (flipX ? -1 : 1)
    const dx = v[c]! - v[b]!, dy = v[c + 1]! - v[b + 1]!
    const flipY = x * dy - y * dx < 0
    const ratio = Math.hypot(dx, dy) / Math.hypot(x, y)
    const origin = { x: (v[a]! + v[c]! - x + y * ratio) / 2, y: (v[a + 1]! + v[c + 1]! - y - x * ratio) / 2 }
    return {
        origin, right: { x: origin.x + x, y: origin.y + y },
        bottom: { x: origin.x - y * ratio, y: origin.y + x * ratio },
        flipX, flipY,
    }
}

/** Even a legal float32 rectangle can drift when its short edge
 * determines the angle of its long edge. Bound all four corner errors
 * in native units, independently of the codec's acceptance tolerance. */
export function matchesImageRectangle(
    vertices: readonly number[], indices: readonly number[], corners: readonly Point[], texture: { flipX: boolean; flipY: boolean },
) {
    const saved = imageRectangle(vertices.map(Math.fround), indices)
    if (corners.length !== 4 || !saved || saved.flipX !== texture.flipX || saved.flipY !== texture.flipY) return false
    const { origin: a, right: b, bottom: d } = saved
    const c = { x: b.x + d.x - a.x, y: b.y + d.y - a.y }
    return [a, b, c, d].every(({ x, y }, i) => Math.hypot(x - corners[i]!.x, y - corners[i]!.y) <= 0.01)
}
