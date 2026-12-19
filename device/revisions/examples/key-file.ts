import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'

export function readSecret(path: string) {
    const stdin = path === '-'
    let fd = 0
    try {
        fd = stdin ? 0 : openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        const meta = fstatSync(fd)
        if (meta.isFile() ? meta.mode & 0o077 : !stdin || process.stdin.isTTY)
            throw Error()
        let value = ''
        const bytes = Buffer.alloc(8192)
        for (;;) {
            const n = readSync(fd, bytes)
            if (!n) return value.replace(/\r?\n$/, '')
            value += bytes.toString('latin1', 0, n)
            if (value.length > (8 << 20) + 2) throw Error('Invalid API key')
        }
    } catch {
        throw Error('Use a private API key file or pipe')
    } finally { if (!stdin && fd) closeSync(fd) }
}
