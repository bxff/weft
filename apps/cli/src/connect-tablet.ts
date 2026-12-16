import { createDecipheriv, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

const maxBytes = (1 << 20) + 12 + 16

// The link fragment stays in this browser. Even the loopback request carries
// only ciphertext, and only this invocation has the key to open it.
export async function connectTablet(site: string, dry: boolean, check: (data: string) => string,
    announce = (url: string) => console.log('Open this private link on this computer within 10 minutes:\n' + url)) {
    const url = new URL(site)
    const local = url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)
    if ((!local && url.protocol !== 'https:') || url.username || url.password || url.href !== url.origin + '/') {
        throw Error('Use the HTTPS origin of your Weft site, for example https://weft.page')
    }
    if (dry) return
    const key = randomBytes(32)
    return new Promise<string>((resolve, reject) => {
        let port = 0
        let done = false
        const server = createServer({ requestTimeout: 15000 }, async (request, response) => {
            const fail = () => response.writeHead(400, { Connection: 'close' }).end()
            if (request.headers.host !== '127.0.0.1:' + port || request.headers.origin !== url.origin ||
                request.url !== '/tablet' || done) return fail()
            response.setHeader('Access-Control-Allow-Origin', url.origin)
            response.setHeader('Cache-Control', 'no-store')
            if (request.method === 'OPTIONS') {
                response.writeHead(204, {
                    'Access-Control-Allow-Methods': 'POST',
                    'Access-Control-Allow-Headers': 'Content-Type',
                    'Access-Control-Allow-Private-Network': 'true',
                }).end()
                return
            }
            if (request.method !== 'POST' || request.headers['content-type'] !== 'application/octet-stream') return fail()
            try {
                const chunks: Buffer[] = []
                let size = 0
                for await (const chunk of request) {
                    size += chunk.length
                    if (size > maxBytes) return fail()
                    chunks.push(chunk)
                }
                if (size < 29 || done) return fail()
                const data = Buffer.concat(chunks)
                const aes = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
                aes.setAuthTag(data.subarray(-16))
                const profile = check(Buffer.concat([aes.update(data.subarray(12, -16)), aes.final()]).toString())
                done = true
                response.writeHead(204, { Connection: 'close' }).end(() => {
                    close()
                    resolve(profile)
                })
            } catch { fail() }
        })
        const timer = setTimeout(() => {
            close()
            reject(Error('Setup link expired. Start setup again.'))
        }, 600000)
        function close() {
            done = true
            clearTimeout(timer)
            server.close()
            server.closeAllConnections()
        }
        server.on('error', error => { close(); reject(error) })
        server.listen(0, '127.0.0.1', () => {
            const address = server.address()
            if (!address || typeof address === 'string') return
            port = address.port
            announce(url.origin + '/settings#tablet-connect=' + port + '.' + key.toString('hex'))
        })
    })
}
