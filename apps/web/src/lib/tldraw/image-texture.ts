import { imageRectangle, matchesImageRectangle } from '@weft/rm-format'
import type { TLImageShape } from 'tldraw'

type Texture = Pick<TLImageShape['props'], 'flipX' | 'flipY' | 'crop'>
type Point = { x: number; y: number }
export type ImageMesh = { vertices: number[]; indices: number[] }
export type ImageFrame = {
    origin: Point; right: Point; bottom: Point
    texture: Texture
    mesh: ImageMesh | null
}

const full: Texture = { flipX: false, flipY: false, crop: null }
const quadIndices = [0, 1, 2, 2, 3, 0]

// Older Weft pages may contain a fractional UV crop. tldraw crops the
// already flipped image, so mirror the crop on each flipped axis.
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

export function imageFrame({ vertices: v, indices }: ImageMesh): ImageFrame | undefined {
    const frame = imageRectangle(v, indices)
    if (frame) {
        const { flipX, flipY, ...points } = frame
        return { ...points, texture: { flipX, flipY, crop: null }, mesh: null }
    }
    // Retain the actual triangles of an unfamiliar placement for read-only
    // display. Never turn an arbitrary mesh into a new rectangular photo.
    if (v.length < 12 || v.length % 4 || !v.every(Number.isFinite) || !indices.length ||
        indices.length % 3 || indices.some(i => !Number.isInteger(i) || i < 0 || i >= v.length / 4)) return
    let x = Infinity, y = Infinity, maxX = -Infinity, maxY = -Infinity
    for (let i = 0; i < v.length; i += 4) {
        x = Math.min(x, v[i]!)
        y = Math.min(y, v[i + 1]!)
        maxX = Math.max(maxX, v[i]!)
        maxY = Math.max(maxY, v[i + 1]!)
    }
    if (!(maxX > x && maxY > y)) return
    const vertices = v.slice()
    for (let i = 0; i < v.length; i += 4) {
        vertices[i] = (v[i]! - x) / (maxX - x)
        vertices[i + 1] = (v[i + 1]! - y) / (maxY - y)
    }
    return {
        origin: { x, y }, right: { x: maxX, y }, bottom: { x, y: maxY },
        texture: full, mesh: { vertices, indices: indices.slice() },
    }
}

/** Clipped UV transforms for the editor's SVG and the cover canvas. */
export function imageFaces(mesh: ImageMesh) {
    const { vertices: v, indices } = mesh
    type Matrix = [number, number, number, number, number, number]
    const faces: { matrix: Matrix; paths: string[] }[] = []
    for (let i = 0; i < indices.length; i += 3) {
        const a = 4 * indices[i]!, b = 4 * indices[i + 1]!, c = 4 * indices[i + 2]!
        const u = v[a + 2]!, t = v[a + 3]!
        const ux = v[b + 2]! - u, uy = v[b + 3]! - t
        const vx = v[c + 2]! - u, vy = v[c + 3]! - t
        const det = ux * vy - uy * vx
        if (!det) continue
        const row = (k: number) => {
            const start = v[a + k]!, du = v[b + k]! - start, dv = v[c + k]! - start
            const x = (du * vy - dv * uy) / det
            const y = (dv * ux - du * vx) / det
            return [x, y, start - x * u - y * t] as const
        }
        const [xx, xy, x] = row(0), [yx, yy, y] = row(1)
        const matrix: Matrix = [xx, yx, xy, yy, x, y]
        if (!matrix.every(Number.isFinite)) continue
        const area = (v[b]! - v[a]!) * (v[c + 1]! - v[a + 1]!) - (v[c]! - v[a]!) * (v[b + 1]! - v[a + 1]!)
        const order = area < 0 ? [a, c, b] : [a, b, c]
        const path = 'M' + order.map(j => [v[j], v[j + 1]].join(',')).join('L') + 'Z'
        // Clip adjacent triangles with a shared affine transform together.
        // Separate antialiased edges would leave a seam across an older crop.
        for (const [j, n] of matrix.entries()) matrix[j] = Number(n.toPrecision(14))
        const previous = faces.at(-1)
        if (previous && previous.matrix.every((n, j) => n === matrix[j])) previous.paths.push(path)
        else faces.push({ matrix, paths: [path] })
    }
    return faces
}

/** Carry each original vertex through the change in editor basis. In
 * particular, a translation leaves the native residuals and winding alone. */
export function imageVertices(source: number[], corners: Point[], texture: Texture, indices = quadIndices) {
    const frame = imageFrame({ vertices: source, indices })
    if (!frame) throw Error('Invalid image placement')
    const { origin, right, bottom } = frame
    const ux = right.x - origin.x, uy = right.y - origin.y
    const vx = bottom.x - origin.x, vy = bottom.y - origin.y
    const det = ux * vy - uy * vx
    const p = corners[0]!, q = corners[1]!, r = corners[3]!
    const vertices = source.slice()
    const current = frame.mesh ? imageTexture(source) : frame.texture
    for (let i = 0; i < source.length; i += 4) {
        const x = source[i]! - origin.x, y = source[i + 1]! - origin.y
        const a = (x * vy - y * vx) / det
        const b = (y * ux - x * uy) / det
        vertices[i] = p.x + a * (q.x - p.x) + b * (r.x - p.x)
        vertices[i + 1] = p.y + a * (q.y - p.y) + b * (r.y - p.y)
        if (!current) continue
        if (texture.crop || current.crop) {
            // Older crop previews remain reversible. The editor and writer
            // both reject new non-unit texture coordinates.
            const { topLeft, bottomRight } = texture.crop ?? { topLeft: { x: 0, y: 0 }, bottomRight: { x: 1, y: 1 } }
            const u = i === 0 || i === 12 ? topLeft.x : bottomRight.x
            const v = i < 8 ? topLeft.y : bottomRight.y
            vertices[i + 2] = texture.flipX ? 1 - u : u
            vertices[i + 3] = texture.flipY ? 1 - v : v
        } else {
            if (texture.flipX !== current.flipX) vertices[i + 2] = 1 - source[i + 2]!
            if (texture.flipY !== current.flipY) vertices[i + 3] = 1 - source[i + 3]!
        }
    }
    // Legacy meshes are display-only. Never promote a crop to a full photo.
    if (frame.mesh || texture.crop) return vertices

    // Flipping can pick a different texture edge to determine the angle.
    const faithful = () => matchesImageRectangle(vertices, indices, corners, texture)
    if (faithful()) return vertices

    // Keep UV residuals and triangle slots. Only replace XY residuals
    // when carrying them through the gesture loses the requested pose.
    for (let i = 0; i < vertices.length; i += 4) {
        const right = (vertices[i + 2]! > 0.5) !== texture.flipX
        const bottom = (vertices[i + 3]! > 0.5) !== texture.flipY
        const corner = corners[bottom ? (right ? 2 : 3) : (right ? 1 : 0)]!
        vertices[i] = corner.x
        vertices[i + 1] = corner.y
    }
    if (!faithful()) throw new RangeError('This photo cannot keep its position on the tablet. Resize, move or undo it.')
    return vertices
}
