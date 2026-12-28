import { once } from 'node:events'
import { homedir } from 'node:os'
import { startMac } from './mac.mjs'

// Only the local launcher gets the private address. If the launcher crashes,
// its pipe closes too, so there is no unattended listener.
if (process.stdin.isTTY || process.stdout.isTTY) throw Error('Start Try Weft from Finder.')
const { stop, url } = await startMac(homedir(), false)
process.stdout.write(url + '\n')
await once(process.stdin.resume(), 'end')
await stop()
