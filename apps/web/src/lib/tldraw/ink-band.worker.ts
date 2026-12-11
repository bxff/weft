// Device-pixel rows have independent destinations. Each band composites its
// intersecting strokes in document order, retaining point arrays between jobs.
import { rasterizePaperProInk, type NativeCamera, type NativeStroke } from '@weft/rm-ink/paper-pro'

export type InkBand = {camera: NativeCamera; order: number[]; insert: [number, NativeStroke][]}
let previous = new Map<number, NativeStroke>()
self.onmessage = ({data}: MessageEvent<InkBand>) => {
    for (const [id, stroke] of data.insert) previous.set(id, stroke)
    const next = new Map(data.order.map(id => [id, previous.get(id)!]))
    previous = next
    const pixels = rasterizePaperProInk(Array.from(next.values()), data.camera)
    self.postMessage(pixels, {transfer:[pixels.buffer]})
}
