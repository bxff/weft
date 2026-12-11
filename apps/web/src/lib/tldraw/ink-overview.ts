import { RM_SCALE } from '@weft/rm-ink'
import type { NativeCamera } from '@weft/rm-ink/paper-pro'

export function visibleArea(from: NativeCamera | undefined, to: NativeCamera) {
    if (!from) return 0
    const ratio = to.scale / from.scale
    const left = to.x - from.x * ratio, top = to.y - from.y * ratio
    const width = Math.min(to.width, left + from.width * ratio) - Math.max(0, left)
    const height = Math.min(to.height, top + from.height * ratio) - Math.max(0, top)
    return Math.max(0, width) * Math.max(0, height)
}

/** Prepare the cutout when detail arrives. A CSS path over the page bitmap
 * causes Gecko to rerasterize its mask on every fractional zoom step. */
export function inkOverview(canvas: HTMLCanvasElement) {
    const ctx = canvas.getContext('2d')
    let source: ImageBitmap | undefined
    let view: NativeCamera | undefined
    let cutout: string | undefined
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
        set(bitmap: ImageBitmap, camera: NativeCamera) {
            clear()
            if (!ctx) {
                bitmap.close()
                return
            }
            cutout = undefined
            source = bitmap
            view = camera
            canvas.width = camera.width
            canvas.height = camera.height
        },
        get ready() { return !!source },
        show(current: NativeCamera, exact?: NativeCamera) {
            const uncovered = visibleArea(exact, current) < current.width * current.height - 0.5
            const display = uncovered && visibleArea(view, current) > 0 ? 'block' : 'none'
            if (canvas.style.display !== display) canvas.style.display = display
            return display === 'block'
        },
        place, clear,
    }
}
