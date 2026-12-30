// Delay the receiver's initial notebook reads and optionally hold a pen
// acknowledgement. All writes go through the real loopback test relay.
import { createServer, request } from 'node:http'
import { once } from 'node:events'

export async function coldReceiver(origin: string, cold: Set<string>) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Private relay required')
    const waiting = new Set<string>()
    const reads: { scope: string, op: string, start: number, end?: number }[] = []
    const appends: { scope: string, status: number, held: boolean }[] = []
    let withhold: string | undefined
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const server = createServer(async (req, res) => {
        const path = req.url!
        const scope = /^\/api\/encrypted\/v3\/([0-9a-f]+)\/append$/.exec(path)?.[1]
        const attempt = scope && { scope, status: 0, held: false }
        if (attempt) appends.push(attempt)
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
            if (attempt) attempt.status = reply.statusCode!
            if (attempt && attempt.status === 200 && attempt.scope === withhold) {
                // Consume the successful reply but leave the sender
                // waiting until the test stops the first process.
                withhold = undefined
                attempt.held = true
                reply.resume()
                return
            }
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
        waiting, reads, release, appends,
        holdReply(scope: string) { withhold = scope },
        async close() {
            release()
            const closed = once(server, 'close')
            server.close()
            server.closeAllConnections()
            await closed
        },
    }
}
