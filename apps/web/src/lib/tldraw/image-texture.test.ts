import { expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Mat } from 'tldraw'
import { imageCorners } from '@weft/rm-format'
import { RM_SCALE } from '@weft/rm-ink'
import { StudioController } from './controller'
import { ImageMeshPreview } from './NativeImageUtil'
import { imageFrame, imageTexture, imageVertices } from './image-texture'

const full = [0, 0, 0, 0, 20, 0, 1, 0, 20, 10, 1, 1, 0, 10, 0, 1]
const moved = [{ x: 1, y: 2 }, { x: 21, y: 2 }, { x: 21, y: 12 }, { x: 1, y: 12 }]

test('crop coordinates follow the displayed photo through either flip on older Weft pages', () => {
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

const quad = [0, 1, 2, 2, 3, 0]
function rotated(reflect: boolean) {
    return moved.flatMap(({ x, y }, i) => [
        100 + 0.6 * x - 0.8 * y, 200 + (reflect ? -1 : 1) * (0.8 * x + 0.6 * y),
        full[i * 4 + 2]!, full[i * 4 + 3]!,
    ])
}

test('native axes follow UV corners regardless of winding, diagonal, storage order or reflection', () => {
    for (const order of [[0, 1, 2, 3], [2, 0, 3, 1], [1, 3, 2, 0], [3, 2, 1, 0]]) {
        for (const triangles of [quad, [3, 2, 1, 1, 0, 3]]) for (const reflect of [false, true]) {
            const original = rotated(reflect)
            const vertices = order.flatMap(i => original.slice(i * 4, i * 4 + 4))
            const indices = triangles.map(i => order.indexOf(i))
            expect(imageCorners(vertices, indices)).toEqual([order.indexOf(0), order.indexOf(1), order.indexOf(2), order.indexOf(3)])
            const frame = imageFrame({ vertices, indices })!
            expect(frame.mesh).toBeNull()
            const { origin: o, right: r, bottom: b, texture } = frame
            for (let i = 0; i < vertices.length; i += 4) {
                const u = Math.abs(Number(texture.flipX) - vertices[i + 2]!)
                const v = Math.abs(Number(texture.flipY) - vertices[i + 3]!)
                expect(o.x + u * (r.x - o.x) + v * (b.x - o.x)).toBeCloseTo(vertices[i]!, 8)
                expect(o.y + u * (r.y - o.y) + v * (b.y - o.y)).toBeCloseTo(vertices[i + 1]!, 8)
            }
            const corners = [o, r, { x: r.x + b.x - o.x, y: r.y + b.y - o.y }, b]
                .map(({ x, y }) => ({ x: 920 - 2 * y, y: 150 + 2 * x }))
            const output = imageVertices(vertices, corners, texture, indices)
            expect(imageCorners(output, indices)).not.toBeNull()
            for (let i = 0; i < output.length; i += 4) {
                expect(output[i]).toBeCloseTo(920 - 2 * vertices[i + 1]!, 8)
                expect(output[i + 1]).toBeCloseTo(150 + 2 * vertices[i]!, 8)
                expect(output.slice(i + 2, i + 4)).toEqual(vertices.slice(i + 2, i + 4))
            }
        }
    }
})

test('a reflected photo retains its original vertex slots through controller placement and a drag', () => {
    const id = 'shape:photo', key = 'photo:4'
    const source = { kind: 'image', filename: 'photo.png', vertices: rotated(true), indices: quad,
        uuid: { value: new Uint8Array(16) } }
    // A small native closure residual is legal. It should not be rounded away.
    source.vertices[12] = source.vertices[12]! + 0.04
    const off = { dx: 10, dy: 80 }
    const controller = Object.assign(Object.create(StudioController.prototype), {
        disposed: true, createNativeImageAsset: () => 'asset:photo', erased: new Map(),
        inkShapes: new Map([[key, id]]), inkImageSources: new Map([[key, source]]), inkShapeOff: new Map([[key, off]]),
    })
    const shape = controller.imageRecord(id, source, off)
    expect(shape.isLocked).toBe(false)
    expect(shape.props.flipY).toBe(true)
    controller.editor = { getShape: () => shape,
        getShapePageTransform: () => Mat.Translate(shape.x + 25 * RM_SCALE, shape.y).rotate(shape.rotation) }
    const output = controller.projectImageMove(id).vertices
    expect(output.map(Math.fround)).toEqual(source.vertices.map((n, i) => Math.fround(i % 4 ? n : n + 25)))
    shape.props.flipX = true
    const flipped = controller.projectImageMove(id).vertices
    expect(flipped.filter((_: number, i: number) => i % 4 === 2)).toEqual([1, 0, 0, 1])
    expect(imageFrame({ vertices: flipped, indices: quad })!.texture).toMatchObject({ flipX: true, flipY: true })
    shape.props.crop = { topLeft: { x: 0.2, y: 0 }, bottomRight: { x: 1, y: 1 } }
    expect(controller.projectImageMove(id)).toBeNull()
})

test('a crop, skewed quad and triangle retain their actual UV triangles as read-only previews', () => {
    const cropped = full.map((n, i) => i % 4 === 2 ? 0.2 + n * 0.8 : n)
    const skewed = full.map((n, i) => i === 8 ? n + 7 : n)
    for (const [vertices, indices] of [[cropped, quad], [skewed, quad], [full.slice(0, 12), quad.slice(0, 3)]] as const) {
        expect(imageCorners(vertices, indices)).toBeNull()
        const mesh = imageFrame({ vertices, indices })!.mesh!
        expect(mesh.indices).toEqual(indices)
        expect(mesh.vertices.filter((_, i) => i % 4 >= 2)).toEqual(vertices.filter((_, i) => i % 4 >= 2))
        const svg = renderToStaticMarkup(createElement(ImageMeshPreview, { mesh, src: 'data:image/png;base64,', w: 80, h: 40 }))
        const paths = [...svg.matchAll(/<path d="([^"]+)"/g)].map(m => m[1]).join('')
        expect(paths.match(/M/g)?.length).toBe(indices.length / 3)
        const transforms = svg.match(/transform="matrix\(/g)
        expect(transforms?.length).toBe(vertices === cropped ? 1 : indices.length / 3)
    }
    expect(imageCorners(full, [0, 1, 2, 2, 1, 0])).toBeNull()
    expect(imageCorners(full, [0, 1, 2, 3, 2, 4])).toBeNull()
})

test('native display marks reject local unlock, erase and crop while remote reconciliation can replace them', () => {
    const handlers: Record<string, (...args: unknown[]) => unknown> = {}
    const register = (key: string) => (_: string, handler: (...args: unknown[]) => unknown) => {
        handlers[key] = handler
        return () => { delete handlers[key] }
    }
    const controller = Object.assign(Object.create(StudioController.prototype), { editor: { sideEffects: {
        registerBeforeCreateHandler: register('create'),
        registerBeforeChangeHandler: register('change'), registerBeforeDeleteHandler: register('remove'),
    } } })
    const release = controller.guardNativeMarks()
    const locked = { meta: { weftReadOnlyNative: true }, isLocked: true }
    const unlocked = { meta: {}, isLocked: false }
    expect(handlers.change!(locked, unlocked, 'user')).toBe(locked)
    expect(handlers.change!(locked, unlocked, 'remote')).toBe(unlocked)
    expect(handlers.remove!(locked, 'user')).toBe(false)
    expect(handlers.remove!(locked, 'remote')).toBeUndefined()
    const image = { type: 'image', meta: { rmBrush: 'rm-image' }, props: { crop: null } }
    expect(handlers.change!(image, { ...image, x: 5, props: { crop: {} } }, 'user')).toBe(image)
    for (const mark of [image, { type: 'draw', meta: { rmBrush: 'highlighter', rmArgb: 0x40112233 } },
        { type: 'device-text', meta: {} }, { type: 'pdf-highlight', meta: {} }]) {
        const full = { ...mark, opacity: 1 }
        const faded = { ...full, opacity: 0 }
        expect(handlers.create!(faded, 'user')).toEqual(full)
        expect(handlers.change!(full, faded, 'user')).toBe(full)
        expect(handlers.change!(full, { ...faded, x: 20 }, 'user')).toEqual({ ...full, x: 20 })
        expect(handlers.change!(full, faded, 'remote')).toBe(faded)
    }
    const editable = { type: 'draw', meta: { weft: true }, opacity: 0.5 }
    const detached = { ...editable, meta: { ...editable.meta, detached: true }, opacity: 0 }
    expect(handlers.create!(editable, 'user')).toBe(editable)
    expect(handlers.change!(editable, detached, 'remote')).toBe(detached)
    expect(handlers.create!(detached, 'user')).toBe(detached)
    release()
    expect(handlers).toEqual({})
})

test('the display guard keeps photos with missing stamp or origin authors read-only', () => {
    const controller = Object.create(StudioController.prototype)
    const stamp = { part1: 1, part2: 2 }
    const absent = { part1: 3, part2: 4 }
    const locked = (timestamp: typeof stamp, extraValueData = new Uint8Array()) => {
        controller.nativeColors({
            authorTable: () => new Map([[1, 'author']]),
            blocks: [{ type: 'sceneImageItem', itemId: stamp, version: { current: 2 },
                image: { uuid: { timestamp }, timestamp }, extraValueData, extraData: new Uint8Array() }],
        })
        return controller.paintColors.opaqueImages.has('1:2')
    }
    expect(locked(stamp)).toBe(false)
    expect(locked(stamp, Uint8Array.of(0x5f, 1, 5))).toBe(false)
    expect(locked(absent, Uint8Array.of(0x5f, 1, 5))).toBe(true)
    expect(locked(stamp, Uint8Array.of(0x5f, 3, 4))).toBe(true)
    expect(locked(stamp, Uint8Array.of(0x5f, 1, 5, 0x61, 1))).toBe(true)
})
