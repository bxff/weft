export function inkCompositor(first: HTMLCanvasElement, onFailure: () => void) {
    if (!first.transferControlToOffscreen) return
    const second = first.cloneNode(false) as HTMLCanvasElement
    second.removeAttribute('data-weft-paper-pro-ink')
    const canvases = [first, second] as const
    let front: 0 | 1 = 0
    let worker: Worker | undefined
    let pending: ((published: boolean) => void) | undefined
    const complete = (ok: boolean) => {
        pending?.(ok)
        pending = undefined
        if (!ok) onFailure()
    }
    return {
        prepare(image: ImageBitmap) {
            return new Promise<boolean>(resolve => {
                pending = resolve
                try {
                    if (!worker) {
                        first.after(second)
                        worker = new Worker(new URL('./ink-display.worker.ts', import.meta.url), {type:'module'})
                        worker.onmessage = event => complete(event.data === true)
                        worker.onerror = () => complete(false)
                        const surfaces = canvases.map(c => c.transferControlToOffscreen())
                        worker.postMessage(surfaces, surfaces)
                    }
                    worker.postMessage({slot:1-front, image}, [image])
                } catch {
                    image.close()
                    complete(false)
                }
            })
        },
        publish() {
            const previous = canvases[front]
            previous.style.display = 'none'
            previous.removeAttribute('data-weft-paper-pro-ink')
            delete previous.dataset.camera
            front = front === 0 ? 1 : 0
            const current = canvases[front]
            current.style.zIndex = previous.style.zIndex
            current.setAttribute('data-weft-paper-pro-ink', '')
            return current
        },
        dispose() {
            worker?.terminate()
            pending?.(false)
            pending = undefined
        },
    }
}
