import {
    placeNativeLine, rasterizePaperProInk,
    type NativeCamera, type NativeRasterRegion, type NativeStroke,
} from '@weft/rm-ink/paper-pro'

// The Paper Pro landscape view composites two rasters on a turn back.
// Clipping the ordinary page pass to the same rectangle is insufficient.
// Both the grain table and edge rounding depend on the surface origin.
export function returnSurface(bounds: NativeRasterRegion | undefined, camera: NativeCamera) {
    if (!bounds || !camera.landscape || camera.scale !== 1 || (camera.rasterScale ?? 1) !== 1) return
    const left = bounds.left + camera.x
    const top = bounds.top + camera.y
    const right = bounds.right + camera.x
    const bottom = bounds.bottom + camera.y
    if (![left, top, right, bottom].every(Number.isSafeInteger) ||
        left < 0 || top < 0 || right > camera.width || bottom > camera.height ||
        left >= right || top >= bottom) return
    return { left, top, right, bottom }
}

export function paintReturnedInk(
    strokes: readonly NativeStroke[], camera: NativeCamera, frame: Uint8ClampedArray, area: NativeRasterRegion,
) {
    const { left, top, right, bottom } = area
    const width = right - left
    const height = bottom - top
    // Copy the original glyphs before either pass. Translucent strokes
    // must meet the same background exactly once on both surfaces.
    const column = new Uint8ClampedArray(4 * width * height)
    for (let y = 0; y < height; y++) {
        const start = 4 * ((top + y) * camera.width + left)
        column.set(frame.subarray(start, start + 4 * width), 4 * y * width)
    }
    rasterizePaperProInk(strokes, camera, frame)
    const dx = camera.x - left
    const dy = camera.y - top
    const local = strokes.map(({ line: { grainOrigin, ...line }, argb, layer, layerBounds }) => ({
        line: placeNativeLine(line, dx, dy, {
            dx: dx + (grainOrigin?.dx ?? 0),
            dy: dy + (grainOrigin?.dy ?? 0),
        }),
        argb, layer, layerBounds: layerBounds && {
            left: layerBounds.left + dx, top: layerBounds.top + dy,
            right: layerBounds.right + dx, bottom: layerBounds.bottom + dy,
        },
    }))
    rasterizePaperProInk(local, { ...camera, width, height, x: 0, y: 0 }, column)
    for (let y = 0; y < height; y++) {
        const start = 4 * y * width
        frame.set(column.subarray(start, start + 4 * width), 4 * ((top + y) * camera.width + left))
    }
}
