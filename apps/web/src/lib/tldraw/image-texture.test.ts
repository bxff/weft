import { expect, test } from 'bun:test'
import { imageTexture, imageVertices } from './image-texture'

const full = [0, 0, 0, 0, 20, 0, 1, 0, 20, 10, 1, 1, 0, 10, 0, 1]
const moved = [{ x: 1, y: 2 }, { x: 21, y: 2 }, { x: 21, y: 12 }, { x: 1, y: 12 }]

test('crop coordinates follow the displayed photo through either flip and a native round trip', () => {
    const crop = { topLeft: { x: 0.25, y: 0.125 }, bottomRight: { x: 1, y: 0.75 } }
    for (const flipX of [false, true]) for (const flipY of [false, true]) {
        const texture = { flipX, flipY, crop }
        const v = imageVertices(full, moved, texture)
        expect(v.slice(2, 4)).toEqual([flipX ? 0.75 : 0.25, flipY ? 0.875 : 0.125])
        expect(v.slice(10, 12)).toEqual([flipX ? 0 : 1, flipY ? 0.25 : 0.75])
        expect(imageTexture(v)).toEqual(texture)
        expect(imageVertices(v, moved, imageTexture(v)!)).toEqual(v)
    }
})

test('moving or copying an unsupported texture mapping keeps every native UV pair', () => {
    const quad = [...full]
    quad[6] = 0.875
    expect(imageTexture(quad)).toBeUndefined()
    expect(imageVertices(quad, moved, imageTexture(full)!)).toEqual([
        1, 2, 0, 0, 21, 2, 0.875, 0, 21, 12, 1, 1, 1, 12, 0, 1,
    ])
})
