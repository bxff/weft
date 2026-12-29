import { once } from 'node:events'
import { connect, createServer, type Socket } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'

// Carry the actual browser and daemon connections, including live notifications.
// A socket pays propagation delay in each direction, not another RTT for
// each TCP chunk. Do not inspect, log or construct any application messages.
export async function relayLink(origin: string) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Private relay required')
    const port = Number(new URL(origin).port)
    const sockets = new Set<Socket>()
    let received = 0, sent = 0
    let halfRTT = 0, offline = false, bytesPerMs = Infinity
    function forward(source: Socket, target: Socket) {
        let finish = 0, queued = 0
        let pipe = Promise.resolve()
        source.on('data', chunk => {
            // Assign arrival times at ingress. Serializing both propagation
            // and transmission per TCP chunk would invent one RTT per 64 KiB.
            if (source.remotePort === port) received += chunk.length
            else sent += chunk.length
            const due = finish = Math.max(finish, performance.now() + halfRTT) + chunk.length / bytesPerMs
            queued += chunk.length
            if (queued >= 2 << 20) source.pause()
            pipe = pipe.then(async () => {
                if (target.destroyed) return
                const delay = due - performance.now()
                if (delay > 0) await wait(delay)
                if (!target.destroyed && !target.write(chunk)) await once(target, 'drain')
                queued -= chunk.length
                if (queued < 2 << 20 && source.isPaused()) source.resume()
            }).catch(() => { target.destroy() })
        })
        source.on('end', () => { void pipe.then(() => target.end()) })
    }
    const server = createServer(client => {
        if (offline) return void client.destroy()
        const upstream = connect(port, '127.0.0.1')
        for (const [source, target] of [[client, upstream], [upstream, client]] as const) {
            source.setNoDelay()
            sockets.add(source)
            source.on('error', () => target.destroy())
            source.on('close', () => { sockets.delete(source); target.destroy() })
            forward(source, target)
        }
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing test port')
    return {
        sentBytes: () => sent,
        receivedBytes: () => received,
        origin: 'http://127.0.0.1:' + address.port,
        shape(rttMs: number, kbps: number) {
            if (!Number.isFinite(rttMs) || rttMs < 0 || !(kbps > 0)) throw Error('Invalid test link')
            halfRTT = rttMs / 2
            bytesPerMs = kbps / 8
        },
        disconnect() {
            offline = true
            for (const socket of sockets) socket.destroy()
        },
        reconnect() { offline = false },
        async close() {
            this.disconnect()
            await new Promise<void>((resolve, reject) =>
                server.close(error => error ? reject(error) : resolve()))
        },
    }
}
