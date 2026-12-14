import type { TLImageShape } from 'tldraw'

type Texture = Pick<TLImageShape['props'], 'flipX' | 'flipY' | 'crop'>

// Each native corner is (x, y, u, v). tldraw crops the already flipped
// image, so the crop coordinates must be mirrored along each flipped axis.
export function imageTexture(v: number[]): Texture | undefined {
    const u0 = v[2]!, v0 = v[3]!, u1 = v[10]!, v1 = v[11]!
    if (v.length !== 16 || v[6] !== u1 || v[7] !== v0 || v[14] !== u0 || v[15] !== v1 ||
        u0 === u1 || v0 === v1 || ![u0, v0, u1, v1].every(n => n >= 0 && n <= 1)) return
    const flipX = u0 > u1, flipY = v0 > v1
    const topLeft = { x: flipX ? 1 - u0 : u0, y: flipY ? 1 - v0 : v0 }
    const bottomRight = { x: flipX ? 1 - u1 : u1, y: flipY ? 1 - v1 : v1 }
    const full = !topLeft.x && !topLeft.y && bottomRight.x === 1 && bottomRight.y === 1
    return { flipX, flipY, crop: full ? null : { topLeft, bottomRight } }
}

export function imageVertices(source: number[], corners: { x: number; y: number }[], { flipX, flipY, crop }: Texture) {
    // Preserve an unfamiliar native mapping verbatim on moves and copies.
    if (!imageTexture(source)) {
        const vertices = source.slice()
        corners.forEach(({ x, y }, i) => {
            vertices[4 * i] = x
            vertices[4 * i + 1] = y
        })
        return vertices
    }
    const { topLeft, bottomRight } = crop ?? { topLeft: { x: 0, y: 0 }, bottomRight: { x: 1, y: 1 } }
    return corners.flatMap(({ x, y }, i) => {
        const u = i === 0 || i === 3 ? topLeft.x : bottomRight.x
        const v = i < 2 ? topLeft.y : bottomRight.y
        return [x, y, flipX ? 1 - u : u, flipY ? 1 - v : v]
    })
}
