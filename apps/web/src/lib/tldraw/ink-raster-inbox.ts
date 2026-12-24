import type { RasterRequest } from './paper-pro.worker'

type Scene = Extract<RasterRequest, { order: unknown }>
type Insert = Scene['insert'][number]
type Batch = { latest: Scene; prior?: Map<number, Insert> }

// The producer sends a complete draw order, but only sends stroke bytes when
// their ID first appears. A later order alone cannot replace an earlier one.
export function inkRasterInbox(run: (request: RasterRequest) => Promise<void>) {
    let tail = Promise.resolve()
    let open: Batch | undefined
    return (request: RasterRequest) => {
        if (!('order' in request)) {
            // Every camera request is a barrier, even if its pose repeats.
            open = undefined
            return tail = tail.then(() => run(request))
        }
        if (open) {
            for (const insert of open.latest.insert) (open.prior ??= new Map()).set(insert.id, insert)
            // A blocked paint may outlive a burst of insert/remove edits. Do
            // not retain payloads proportional to the length of that burst.
            if (open.prior && open.prior.size > 2 * request.order.length) {
                const live = new Set(request.order.map(entry => entry.id))
                for (const id of open.prior.keys()) if (!live.has(id)) open.prior.delete(id)
            }
            open.latest = request
            return tail
        }
        const batch: Batch = { latest: request }
        open = batch
        return tail = tail.then(() => {
            if (open === batch) open = undefined
            const { latest, prior } = batch
            if (!prior?.size) return run(latest)
            for (const insert of latest.insert) prior.set(insert.id, insert)
            const insert: Insert[] = []
            for (const { id } of latest.order) {
                const stroke = prior.get(id)
                if (stroke) {
                    insert.push(stroke)
                    prior.delete(id)
                }
            }
            return run({ ...latest, insert })
        })
    }
}
