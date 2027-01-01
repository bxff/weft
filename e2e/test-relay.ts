import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

/** Start a private relay for tests that switch away from the application's origin. */
export async function startTestRelay(
    env: NodeJS.ProcessEnv = {},
    opts: { port?: string; staticDir?: string; sourceRoot?: string; databaseUrl?: string } = {},
) {
    const child = spawn(
        join(homedir(), '.bun/bin/bun'),
        ['--no-env-file', 'scripts/test-relay.ts', opts.port ?? '0', ...(opts.staticDir ? [opts.staticDir] : [])],
        {
            cwd: opts.sourceRoot ?? join(import.meta.dirname, '..'),
            env: { HOST: '127.0.0.1', HOME: homedir(), PATH: process.env.PATH, WEFT_TEST_PG_BIN: process.env.WEFT_TEST_PG_BIN, ...env, ...(opts.databaseUrl ? { WEFT_TEST_RELAY_DATABASE: opts.databaseUrl } : {}) },
            stdio: ['ignore', 'pipe', 'inherit'],
        },
    )
    const lines = createInterface({ input: child.stdout })
    const stop = () => child.kill()
    const finished = new Promise<void>(resolve => child.once('close', () => resolve()))
    async function stopAndWait() {
        if (child.exitCode !== null || child.signalCode !== null) return
        stop()
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
            if (await Promise.race([finished.then(() => true), new Promise<boolean>(resolve => {
                timer = setTimeout(() => resolve(false), 5_000)
            })])) return
        } finally { if (timer) clearTimeout(timer) }
        child.kill('SIGKILL')
        try {
            await Promise.race([finished, new Promise<void>((_, reject) => {
                timer = setTimeout(() => reject(Error('Test relay did not exit')), 5_000)
            })])
        } finally { if (timer) clearTimeout(timer) }
        throw Error('Test relay required forced shutdown')
    }
    try {
        const port = await new Promise<string>((resolve, reject) => {
            const timeout = setTimeout(
                () => reject(new Error('Timed out waiting for test relay to listen')),
                35_000,
            )
            lines.on('line', (line) => {
                const ready = /^weft-cloud listening on :(\d+)$/.exec(line)
                if (ready) {
                    clearTimeout(timeout)
                    resolve(ready[1]!)
                }
            })
            lines.once('close', () => {
                clearTimeout(timeout)
                reject(new Error('Test relay exited before reporting its listening port'))
            })
            child.once('error', (error) => {
                clearTimeout(timeout)
                reject(error)
            })
        })
        return { origin: `http://127.0.0.1:${port}`, port, stop, stopAndWait }
    } catch (error) {
        await stopAndWait()
        throw error
    } finally {
        lines.close()
        child.stdout.resume()
    }
}
