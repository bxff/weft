// Prepare the back surface without copying pixels on the input thread. The
// editor decides whether it can publish that surface after upload completes.
let targets: {surface: OffscreenCanvas; context: ImageBitmapRenderingContext | null}[] = []
type DisplayMessage = OffscreenCanvas[] | {slot: number; image: ImageBitmap}
self.onmessage = ({data}: MessageEvent<DisplayMessage>) => {
    if (Array.isArray(data)) {
        targets = data.map(surface => {
            surface.addEventListener('contextlost', () => self.postMessage(false))
            return {surface, context:surface.getContext('bitmaprenderer')}
        })
        return
    }
    const target = targets[data.slot]
    if (!target?.context) {
        data.image.close()
        self.postMessage(false)
        return
    }
    const {surface, context} = target, {image} = data
    if (surface.width !== image.width) surface.width = image.width
    if (surface.height !== image.height) surface.height = image.height
    context.transferFromImageBitmap(image)
    self.postMessage(true)
}
