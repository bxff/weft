import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = realpathSync(fileURLToPath(new URL('.', import.meta.url)))

function external(path) {
    if (!isAbsolute(path)) throw Error()
    const local = relative(root, realpathSync(path))
    if (!isAbsolute(local) && !local.startsWith('..' + sep)) throw Error()
    return path
}

function settings() {
    const path = external(join(homedir(), '.config', 'weft', 'chatgpt.json'))
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
        const info = fstatSync(fd)
        if (!info.isFile() || info.size > 8192 || (info.mode & 0o077)) throw Error()
        const config = JSON.parse(readFileSync(fd, 'utf8'))
        const keys = ['document', 'relay', 'keyFile']
        const valid = value => typeof value === 'string' && value && value.trim() === value && !/\p{Cc}/u.test(value)
        if (Object.keys(config).length !== keys.length ||
            !keys.every(key => Object.hasOwn(config, key) && valid(config[key]))) throw Error()
        return config
    } finally { closeSync(fd) }
}

try {
    if (process.argv.length !== 2) throw Error()
    const { document, relay, keyFile } = settings()
    // The CLI validates the notebook UUID, HTTPS origin and private key file.
    // Do not inherit a broader scope or pass any caller-controlled arguments.
    process.env.WEFT_DOCUMENT_ID = document
    process.env.WEFT_RELAY = relay
    process.env.WEFT_API_KEY_FILE = external(keyFile)
    const { run } = await import('./dist/mcp.js')
    await run('mcp', [])
} catch {
    console.error('Weft could not start. Check ~/.config/weft/chatgpt.json, the notebook ID, relay and private key file. No arguments are accepted.')
    process.exitCode = 1
}
