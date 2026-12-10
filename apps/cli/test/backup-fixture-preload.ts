// Run only in the synthetic stock-tablet CLI test. Verify the CLI targets
// the fixed stock origin before substituting the loopback fixture.
import { mock } from 'bun:test'
import * as fs from 'node:fs'
import * as files from 'node:fs/promises'
import * as http from 'node:http'
import { basename } from 'node:path'
import { Readable, Writable } from 'node:stream'

const directGet = http.get
const directRequest = http.request
mock.module('node:http', () => ({
    ...http,
    request(url: string, options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) {
        const target = new URL(url)
        if (target.origin !== 'http://10.11.99.1' || target.pathname !== '/upload' ||
            options.method !== 'POST' || options.agent !== false) {
            throw Error('Restore attempted a non-stock USB request')
        }
        return directRequest(new URL(target.pathname, process.env.WEFT_TEST_USB_FIXTURE), options, callback)
    },
    get(url: string, options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) {
        const target = new URL(url)
        if (target.origin !== 'http://10.11.99.1' || options.agent !== false) {
            throw Error('Backup attempted a non-stock USB request')
        }
        return directGet(new URL(target.pathname, process.env.WEFT_TEST_USB_FIXTURE), options, callback)
    },
}))

const diskFull = () => Object.assign(Error('Fixture: no space left on device'), { code: 'ENOSPC' })
const realStatfs = files.statfs
const realWriteFile = files.writeFile
mock.module('node:fs/promises', () => ({
    ...files,
    async statfs(path: string, options: { bigint: true }) {
        const blocks = process.env.WEFT_TEST_USB_AVAILABLE_BLOCKS
        if (blocks === 'unknown') throw Error('Fixture: disk space is unavailable')
        if (blocks !== undefined) return { bavail: BigInt(blocks), bsize: 512n }
        return realStatfs(path, options)
    },
    async writeFile(...args: Parameters<typeof files.writeFile>) {
        if (process.env.WEFT_TEST_USB_DISK_FULL_FOR === 'manifest' &&
            typeof args[0] === 'string' && basename(args[0]) === '.manifest.partial') throw diskFull()
        return realWriteFile(...args)
    },
}))

const realCreateWriteStream = fs.createWriteStream
const realCreateReadStream = fs.createReadStream
mock.module('node:fs', () => ({
    ...fs,
    createReadStream(path: string, options: Parameters<typeof fs.createReadStream>[1]) {
        const stream = realCreateReadStream(path, options)
        const replacement = process.env.WEFT_TEST_REPLACE_SAVED_ARCHIVE
        if (!replacement || !path.endsWith('.rmdoc')) return stream
        return Readable.from((async function* () {
            yield* stream
            await files.rename(replacement, path)
        })())
    },
    createWriteStream(path: string, options: Parameters<typeof fs.createWriteStream>[1]) {
        const id = process.env.WEFT_TEST_USB_DISK_FULL_FOR
        if (id && basename(path) === `.${id}.partial`) {
            return new Writable({ write(_chunk, _encoding, callback) { callback(diskFull()) } })
        }
        return realCreateWriteStream(path, options)
    },
}))
