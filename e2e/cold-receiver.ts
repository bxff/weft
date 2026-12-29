// Delay only the receiver's initial notebook reads. All content, authentication
// and policy checks pass through to the real loopback test relay.
import { createServer, request } from 'node:http'
import { once } from 'node:events'

export async function coldReceiver(origin: string, cold: Set<string>) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Private relay required')
    const waiting = new Set<string>()
    const reads: { scope: string, op: string, start: number, end?: number }[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const server = createServer(async (req, res) => {
        const path = req.url!
        const match = /^\/api\/encrypted\/v3\/([0-9a-f]+)\/(inventory|read)$/.exec(path)
        const record = match && { scope: match[1]!, op: match[2]!, start: performance.now(), end: 0 }
        if (record) {
            reads.push(record)
            if (cold.has(record.scope)) {
                waiting.add(record.scope)
                res.on('close', () => waiting.delete(record.scope))
                await gate
                waiting.delete(record.scope)
            }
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
        waiting, reads, release,
        async close() {
            release()
            const closed = once(server, 'close')
            server.close()
            server.closeAllConnections()
            await closed
        },
    }
}
