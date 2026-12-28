import { imageRectangle, matchesImageRectangle } from '@weft/rm-format'
import type { LocalOp } from './apply-ops'

export const imageIndices = [0, 1, 2, 2, 3, 0] as const

export function validPlacement(data: Extract<LocalOp, { type: 'insert-image' }>) {
    const { assetUuid, filename, vertices } = data
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(assetUuid) ||
        ![`${assetUuid}.png`, `${assetUuid}.jpg`].includes(filename) ||
        !Array.isArray(vertices) || vertices.length !== 16 ||
        ![...vertices].every((n, i) => i % 4 < 2 ? Number.isFinite(n) && Number.isFinite(Math.fround(n)) : n === 0 || n === 1))
        return false

    // A new full photo has no native crop or mesh to preserve. Verify the
    // final, translated placement before accepting the file for publication.
    const frame = imageRectangle(vertices, imageIndices)
    if (!frame) return false
    const { origin: a, right: b, bottom: d } = frame
    const c = { x: b.x + d.x - a.x, y: b.y + d.y - a.y }
    return matchesImageRectangle(vertices, imageIndices, [a, b, c, d], frame)
}
