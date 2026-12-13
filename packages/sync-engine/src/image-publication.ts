import type { LocalOp } from './apply-ops'

export function validPlacement(data: Extract<LocalOp, { type: 'insert-image' }>) {
    return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(data.assetUuid) &&
        Array.isArray(data.vertices) && data.vertices.length === 16 &&
        [...data.vertices].every(n => Number.isFinite(n) && Number.isFinite(Math.fround(n))) &&
        [`${data.assetUuid}.png`, `${data.assetUuid}.jpg`].includes(data.filename)
}
