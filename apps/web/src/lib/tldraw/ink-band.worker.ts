// Device-pixel rows have independent destinations. Each band composites its
// intersecting strokes in document order, retaining point arrays between jobs.
import { type NativeCamera, type NativeStroke } from '@weft/rm-ink/paper-pro'

import { inkBitmapWriter } from './ink-bitmap'

const writeBitmap = inkBitmapWriter()

export type InkBand = {
    camera: NativeCamera
    order: number[]
    foreground?: number | undefined
    insert: [number, NativeStroke][]
}
let previous = new Map<number, NativeStroke>()
self.onmessage = async ({ data }: MessageEvent<InkBand>) => {
    for (const [id, stroke] of data.insert) previous.set(id, stroke)
    const next = new Map(data.order.map((id) => [id, previous.get(id)!]))
    previous = next
    const strokes = Array.from(next.values())
    try {
        const image = await writeBitmap(strokes, data.camera, data.foreground)
        self.postMessage(image, { transfer: [image] })
    } catch {
        self.postMessage(null)
    }
}
