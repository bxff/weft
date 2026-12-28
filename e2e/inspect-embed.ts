// Inspect what an independent recipient can decrypt, even if a browser
// hides the page picker. Don't put the invitation in argv or test output.
import init, { document_pages } from '../device/target/revisions/weft_revisions.js'
import { Stream } from '../device/revisions/stream'
import { verifyInvitation } from '../device/revisions/relay-access'
import { MemoryStorage } from '../packages/sync-engine/src/storage'
import { parseInvitation } from '../apps/web/src/lib/branches/link'

const { url, library, privateValues } = JSON.parse(await Bun.stdin.text())
const { origin, hash } = new URL(url)
const invitation = parseInvitation(hash)
if (!invitation || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) || !/^[a-f0-9]{32}$/.test(library))
    throw Error('Expected a local test invitation')
const signal = AbortSignal.timeout(30_000)
const { stream, token, key, role } = await verifyInvitation(origin, invitation, signal)
await init({ module_or_path: await Bun.file('device/target/revisions/weft_revisions_bg.wasm').arrayBuffer() })
const guest = new Stream({ relay: origin, library: stream, key }, {
    store: new MemoryStorage(), guest: role, token: async () => token, signal,
})
try {
    await guest.pull()
    const files = guest.keys().sort()
    const content = await guest.read('', 'content')
    const pdf = await guest.read('', 'pdf')
    if (!content || role === 'view' && !pdf) throw Error('Incomplete share')
    let privateData = false
    // A modified reader can inspect every save it received, not only the
    // materialization currently selected in the UI.
    for (const version of guest.log.versions()) {
        for (const name of guest.keys(version)) {
            const bytes = Buffer.from((await guest.read(version, name))!)
            if (privateValues.some((value: string) => name.includes(value) || bytes.includes(value))) privateData = true
        }
    }
    const request = async (path: string, body?: Uint8Array<ArrayBuffer>) => {
        const res = await fetch(origin + '/api/' + path, {
            method: body ? 'PUT' : 'GET', headers: { authorization: 'Bearer ' + token },
            redirect: 'error', credentials: 'omit', signal, ...(body && { body }),
        })
        await res.body?.cancel()
        return res.status
    }
    const object = crypto.getRandomValues(new Uint8Array(90))
    console.log(JSON.stringify({
        role, files: files.map(key => key.replace(/^[^/]+\//, '').replace(/^.+\.(png|jpg|jpeg)$/, 'photo')).sort(),
        saves: guest.log.count(), pages: document_pages(content).length,
        sheets: pdf && Buffer.from(pdf).toString('latin1').match(/\/Type\s*\/Page\b/g)?.length,
        privateData,
        listGrants: await request('shares'),
        directory: await request('encrypted/v3/' + library + '/inventory'),
        write: await request('encrypted/v3/' + (role === 'edit' ? library : stream) + '/objects/' + Bun.SHA256.hash(object, 'hex'), object),
    }))
} finally { guest.close() }
