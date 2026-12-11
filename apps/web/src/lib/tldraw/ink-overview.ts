import { RM_SCALE } from '@weft/rm-ink'
import type { NativeCamera, NativeRasterRegion } from '@weft/rm-ink/paper-pro'

export function visibleArea(from: NativeCamera | undefined, to: NativeCamera) {
    if (!from) return 0
    const ratio = to.scale / from.scale
    const left = to.x - from.x * ratio, top = to.y - from.y * ratio
    const width = Math.min(to.width, left + from.width * ratio) - Math.max(0, left)
    const height = Math.min(to.height, top + from.height * ratio) - Math.max(0, top)
    return Math.max(0, width) * Math.max(0, height)
}

/** A retained sample can travel with the page until actual painted pixels
 * enter from outside that sample. Empty display margins need no repaint. */
export function coversVisibleInk(source: NativeCamera, bounds: NativeRasterRegion | undefined, sample: NativeCamera, view: NativeCamera) {
    const covers = (size: number, origin: number, min: number, max: number, sampleSize: number, sampleOrigin: number, targetOrigin: number) => {
        const ratio = view.scale / source.scale
        const left = Math.max(0, targetOrigin + (min - origin) * ratio)
        const right = Math.min(size, targetOrigin + (max - origin) * ratio)
        const start = targetOrigin - sampleOrigin * view.scale / sample.scale
        return right <= left || (start <= left + 0.01 && start + sampleSize * view.scale / sample.scale >= right - 0.01)
    }
    return covers(view.width, source.x, bounds?.left ?? 0, bounds?.right ?? source.width, sample.width, sample.x, view.x) &&
        covers(view.height, source.y, bounds?.top ?? 0, bounds?.bottom ?? source.height, sample.height, sample.y, view.y)
}

/** Prepare the cutout when detail arrives. A CSS path over the page bitmap
 * causes Gecko to rerasterize its mask on every fractional zoom step. */
export function inkOverview(canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d')
    let source: ImageBitmap | undefined
    let view: NativeCamera | undefined
    let cutout: string | undefined
    let hasGrain = false
    function clear() {
        canvas.style.display = 'none'
        source?.close()
        source = undefined
        view = undefined
        canvas.width = canvas.height = 0
    }
    function place(detail: HTMLCanvasElement, exact: NativeCamera | undefined, foreground: boolean) {
        if (!source || !view || !ctx) return
        let left = 0, top = 0, right = 0, bottom = 0
        if (exact) {
            const ratio = view.scale / exact.scale
            const x = view.x - exact.x * ratio, y = view.y - exact.y * ratio
            canvas.style.transform = `${detail.style.transform} scale(${1 / ratio}) translate(${-x}px,${-y}px)`
            // Leave the boundary texel under the detail. Independently rounded
            // texture edges otherwise leave a hairline gap during a fractional zoom.
            if (!foreground) {
                left = Math.max(0, Math.ceil(x + 0.5))
                top = Math.max(0, Math.ceil(y + 0.5))
                right = Math.min(view.width, Math.floor(x + exact.width * ratio - 0.5))
                bottom = Math.min(view.height, Math.floor(y + exact.height * ratio - 0.5))
            }
        } else {
            canvas.style.transform = `scale(${RM_SCALE / view.scale}) translate(${-view.x}px,${-view.y}px)`
        }
        const next = [left, top, right, bottom].join(',')
        if (next === cutout) return
        cutout = next
        ctx.globalCompositeOperation = 'copy'
        ctx.drawImage(source, 0, 0)
        if (right > left && bottom > top) ctx.clearRect(left, top, right - left, bottom - top)
    }
    return {
        set(bitmap: ImageBitmap, camera: NativeCamera, textured: boolean) {
            clear()
            if (!ctx) {
                bitmap.close()
                return
            }
            cutout = undefined
            hasGrain = textured
            source = bitmap
            view = camera
            canvas.width = camera.width
            canvas.height = camera.height
        },
        get ready() { return !!source },
        get layer() { return source && view ? { image:source, view, hasGrain } : undefined },
        needed(current: NativeCamera, exact?: NativeCamera) {
            return !!view && visibleArea(view, current) > 0 &&
                (!exact || !coversVisibleInk(view, undefined, exact, current))
        },
        place, clear,
    }
}
