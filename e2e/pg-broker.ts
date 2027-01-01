import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

type Response = { id: number; lease?: string; url?: string; error?: string }
type Pending = { resolve: (value: Response) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

export function startTestDatabaseBroker() {
    const child = spawn(join(homedir(), '.bun/bin/bun'), ['--no-env-file', 'scripts/e2e-pg-broker.ts'], {
        cwd: join(import.meta.dirname, '..'),
        env: { HOME: homedir(), PATH: process.env.PATH, WEFT_TEST_PG_BIN: process.env.WEFT_TEST_PG_BIN,
            WEFT_TEST_PG_CLIENT_BIN: process.env.WEFT_TEST_PG_CLIENT_BIN, WEFT_TEST_REUSE_PG: '1' },
        stdio: ['pipe', 'pipe', 'inherit'],
    })
    const pending = new Map<number, Pending>()
    let id = 0, exited = false
    const lines = createInterface({ input: child.stdout })
    function failAll(error: Error) {
        for (const request of pending.values()) {
            clearTimeout(request.timer)
            request.reject(error)
        }
        pending.clear()
    }
    lines.on('line', line => {
        try {
            const response = JSON.parse(line) as Response
            const request = pending.get(response.id)
            if (!request) throw Error('unexpected database broker reply')
            pending.delete(response.id)
            clearTimeout(request.timer)
            if (response.error) request.reject(new Error(response.error))
            else request.resolve(response)
        } catch (error) {
            failAll(error instanceof Error ? error : new Error('invalid database broker response'))
            child.kill()
        }
    })
    child.once('error', error => { exited = true; failAll(error) })
    child.stdin.on('error', failAll)
    child.once('exit', () => { exited = true; failAll(new Error('test database broker exited')) })
    const finished = new Promise<void>(resolve => child.once('close', () => resolve()))
    function request(op: string, lease?: string) {
        if (exited) return Promise.reject(new Error('test database broker exited'))
        const requestId = ++id
        return new Promise<Response>((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(requestId)
                reject(new Error('test database broker timed out'))
                child.kill()
            }, 35_000)
            pending.set(requestId, { resolve, reject, timer })
            child.stdin.write(JSON.stringify({ id: requestId, op, lease }) + '\n', error => {
                if (error) failAll(error)
            })
        })
    }
    return {
        allocate: async () => {
            const { lease, url } = await request('open')
            if (!lease || !url) throw Error('invalid test database lease')
            let closed = false
            return { url, close: async () => {
                if (closed) return
                closed = true
                await request('close', lease)
            } }
        },
        close: async () => {
            try {
                if (!exited) await request('shutdown')
            } finally {
                child.stdin.end()
                const waitForExit = async (ms: number) => {
                    let timer: ReturnType<typeof setTimeout> | undefined
                    try {
                        return await Promise.race([finished.then(() => true), new Promise<boolean>(resolve => {
                            timer = setTimeout(() => resolve(false), ms)
                        })])
                    } finally { if (timer) clearTimeout(timer) }
                }
                try {
                    if (!await waitForExit(5000)) {
                        child.kill('SIGTERM')
                        if (!await waitForExit(5000)) {
                            child.kill('SIGKILL')
                            if (!await waitForExit(5000)) throw Error('test database broker did not exit')
                        }
                        throw Error('test database broker required forced shutdown')
                    }
                    if (child.exitCode !== 0) throw Error('test database broker exited unsuccessfully')
                } finally {
                    lines.close()
                }
            }
        },
    }
}
