import { expect, test } from 'bun:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Mat } from 'tldraw'
import { imageCorners, isImage, RmDocument } from '@weft/rm-format'
import { applyOps } from '../../../../../packages/sync-engine/src/apply-ops'
import { RM_SCALE } from '@weft/rm-ink'
import { itemRefKey, RefResolver } from '@weft/sync-engine'
import { StudioController } from './controller'
import { ImageMeshPreview, NativeImageUtil } from './NativeImageUtil'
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

test('scaling or flipping a noisy native rectangle preserves the requested corners at float32 precision', () => {
    for (const [w, h, dx, dy, scale, flipX, flipY] of [
        [20, 10, .04, 0, 3, false, false], [100, 2, .04, 0, 1, true, false],
        [2, 100, 0, .04, 1, false, true], [5, 800, 0, .05, 1, false, true],
    ] as const) {
        const source = [0, 0, 0, 0, w, 0, 1, 0, w, h, 1, 1, dx, h + dy, 0, 1].map(Math.fround)
        expect(imageCorners(source, quad)).not.toBeNull()
        for (const angle of [0, .7]) {
            const transform = Mat.Translate(15, 25).rotate(angle)
            const corners = transform.applyToPoints([{ x: 0, y: 0 }, { x: w * scale, y: 0 },
                { x: w * scale, y: h * scale }, { x: 0, y: h * scale }])
            const texture = { flipX, flipY, crop: null }
            const vertices = imageVertices(source, corners, texture, quad).map(Math.fround)
            const frame = imageFrame({ vertices, indices: quad })!
            expect(frame.mesh).toBeNull()
            expect(frame.texture).toEqual(texture)
            const { origin, right, bottom } = frame
            const end = { x: right.x + bottom.x - origin.x, y: right.y + bottom.y - origin.y }
            for (const [i, p] of [origin, right, end, bottom].entries())
                expect(Math.hypot(p.x - corners[i]!.x, p.y - corners[i]!.y)).toBeLessThanOrEqual(.01)
        }
    }
    const far = moved.map(p => ({ x: 1e40 + p.x, y: p.y }))
    expect(() => imageVertices(full, far, imageTexture(full)!)).toThrow(RangeError)
})

test('a registry restriction keeps the native placement without creating or exporting an SDK asset', async () => {
    const authorUuid = '10000000-0000-4000-a000-000000000001'
    const filename = authorUuid + '.png'
    const doc = RmDocument.empty(authorUuid)
    applyOps(doc, { shapes: [] }, [{ type: 'insert-image', assetUuid: authorUuid, filename, vertices: full }], { authorUuid })
    const info = doc.blocks.find(b => b.type === 'sceneImageInfo')!
    const row = info.images[0]!
    const id = 'shape:photo'
    let requests = 0
    const c = Object.assign(Object.create(StudioController.prototype), {
        disposed: true, createNativeImageAsset() { requests++; return 'asset:photo' },
    })
    const current = () => [...doc.tree().walk()].map(([, item]) => item).find(isImage)!
    const shape = c.imageRecord(id, current())
    expect(shape.props.assetId).toBe('asset:photo')
    expect(shape.isLocked).toBe(false)
    const flags = Uint8Array.of(17, 1, 36, 0, 0, 0, 0, 52, 0, 0, 0, 0, 68, 20, 0, 0, 0, 84, 30, 0, 0, 0)
    // A newer registry can change only the restriction. An older row with
    // the same name must never make the full pixels available again.
    const update = { ...row, flags: { timestamp: { ...row.flags.timestamp, part2: 500 }, value: flags } }
    doc.blocks.splice(doc.blocks.indexOf(info), 0, { ...info, images: [update] })
    for (const value of [flags, Uint8Array.of(17, 0, 1), Uint8Array.of(31), new Uint8Array()]) {
        update.flags.value = value
        const before = doc.serialize()
        const page = RmDocument.parse(before, { strictFraming: true })
        const item = [...page.tree().walk()].map(([, mark]) => mark).find(isImage)!
        expect(item.filename).toBe(filename)
        const locked = c.imageRecord(id, item)
        expect(locked).toMatchObject({ x: shape.x, y: shape.y, isLocked: true, meta: { weftReadOnlyNative: true },
            props: { w: shape.props.w, h: shape.props.h, assetId: null } })
        expect(requests).toBe(1)
        expect(renderToStaticMarkup(NativeImageUtil.prototype.component(locked))).toContain('Unsupported native photo')
        await expect(NativeImageUtil.prototype.toSvg(locked, {} as never)).rejects.toThrow(/unsupported/)
        expect(page.serialize()).toEqual(before)
    }
    c.previewPhotos = []
    expect(() => c.imageRecord(id, current())).toThrow('Incomplete photo preview')
    expect(c.previewPhotos).toHaveLength(0)
    c.previewPhotos = undefined

    // A selected placement can still have the old asset attached when the
    // registry changes remotely. Hide that asset immediately and rebind on recovery.
    const key = itemRefKey(new RefResolver(doc).toRef(doc.blocks.find(b => b.type === 'sceneImageItem')!.itemId)!)
    let live = { ...shape, parentId: 'page:photo' }
    Object.assign(c, {
        session: { document: doc, currentOverlay: { shapes: [] } }, pending: new Map(),
        inkShapes: new Map([[key, id]]), inkShapeOff: new Map(), inkImageSources: new Map(), inkLineSources: new Map(),
        anchorOffsetByItem: () => new Map(), syncDeviceTextShape() {}, loadNativeImage() {},
        editor: { getCurrentPageId: () => live.parentId, getShape: () => live, getAsset: () => ({ type: 'image', props: { name: filename } }),
            inputs: { getIsPointing: () => !!live.props.assetId }, getSelectedShapeIds: () => [id],
            run: (fn: () => void) => fn(), updateShapes: ([next]: typeof live[]) => { live = { ...live, ...next } } },
    })
    c.renderInkItems(new Set())
    expect(live.props.assetId).toBeNull()
    expect(live.isLocked).toBe(true)
    update.flags.value = Uint8Array.of(17, 0)
    c.renderInkItems(new Set())
    expect(live.props.assetId).toBe('asset:photo')
    expect(live.isLocked).toBe(false)
    expect(requests).toBe(2)
})
