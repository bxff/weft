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
    let halfRTT = 0, offline = false, bytesPerMs = Infinity
    async function forward(source: Socket, target: Socket) {
        let finish = 0
        try {
            for await (const chunk of source) {
                const now = performance.now()
                finish = Math.max(finish, now + halfRTT) + chunk.length / bytesPerMs
                if (finish > now) await wait(finish - now)
                if (!target.write(chunk)) await once(target, 'drain')
            }
            target.end()
        } catch {
            target.destroy()
        }
    }
    const server = createServer(client => {
        if (offline) return void client.destroy()
        const upstream = connect(port, '127.0.0.1')
        for (const [source, target] of [[client, upstream], [upstream, client]] as const) {
            source.setNoDelay()
            sockets.add(source)
            source.on('error', () => target.destroy())
            source.on('close', () => { sockets.delete(source); target.destroy() })
            void forward(source, target)
        }
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing test port')
    return {
        origin: 'http://127.0.0.1:' + address.port,
        shape(rttMs: number, kbps: number) {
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
            server.close()
            await once(server, 'close')
        },
    }
}
