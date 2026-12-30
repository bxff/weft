// Hold selected requests from the receiver. All content, authentication and
// policy checks pass through to the real loopback test relay on release.
import { createServer, request } from 'node:http'
import { once } from 'node:events'

export async function coldReceiver(origin: string, cold: Set<string>, holdAppend?: (scope: string) => boolean) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Private relay required')
    const waiting = new Set<string>()
    const held: string[] = []
    const reads: { scope: string, op: string, start: number, end?: number }[] = []
    let released = false, release!: () => void
    const gate = new Promise<void>(resolve => { release = () => { released = true; resolve() } })
    const server = createServer(async (req, res) => {
        const path = req.url!
        const [, scope, op] = /^\/api\/encrypted\/v3\/([0-9a-f]+)\/(inventory|read|append)$/.exec(path) ?? []
        const record = scope && op && op !== 'append' && { scope, op, start: performance.now(), end: 0 }
        if (record) reads.push(record)
        if (!released && scope && (record ? cold.has(scope) : holdAppend?.(scope))) {
            held.push(scope)
            waiting.add(scope)
            res.on('close', () => waiting.delete(scope))
            await gate
            waiting.delete(scope)
        }
        if (res.destroyed) return
        const forward = request(origin, { path, method: req.method, headers: { ...req.headers, host: new URL(origin).host } }, reply => {
            res.writeHead(reply.statusCode!, reply.headers)
            reply.on('error', () => res.destroy())
            reply.pipe(res)
        })
        res.on('finish', () => { if (record) record.end = performance.now() })
        res.on('close', () => forward.destroy())
        forward.on('error', () => res.destroy())
        req.pipe(forward)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing loopback port')
    return {
        origin: 'http://127.0.0.1:' + address.port,
        waiting, held, reads, release,
        async close() {
            release()
            const closed = once(server, 'close')
            server.close()
            server.closeAllConnections()
            await closed
        },
    }
}
