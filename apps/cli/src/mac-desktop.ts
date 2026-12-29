import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { LibraryError } from './mac-library'

const exec = promisify(execFile)
const bundle = 'com.remarkable.desktop'

// NSRunningApplication.terminate requests a normal quit. A successful
// request is not an exit. Leave any save prompt or cancellation to the user.
const quit = `
ObjC.import('AppKit')
function run(args) {
    const matches = () => $.NSRunningApplication.runningApplicationsWithBundleIdentifier(args[0])
    const apps = matches()
    const count = apps.count
    if (count === 0 || count === '0') return 'closed'
    if (count !== 1 && count !== '1') return 'busy'
    const app = apps.objectAtIndex(0)
    if (!app.terminate) return 'busy'
    const end = Date.now() + 8000
    while (Date.now() < end) {
        $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.1))
        const left = matches().count
        if (left === 0 || left === '0') return 'quit'
    }
    return 'busy'
}`

export const desktopApp = {
    async quit() {
        const result = await exec('/usr/bin/osascript', ['-l', 'JavaScript', '-e', quit, bundle], { timeout: 10000 })
            .then(({ stdout }) => stdout.trim(), () => '')
        if (result !== 'closed' && result !== 'quit')
            throw new LibraryError('reMarkable is still open. Your draft is safe. Quit the app with ⌘Q and try Send page again.')
        return result === 'quit'
    },
    async open() {
        await exec('/usr/bin/open', ['-b', bundle], { timeout: 10000 })
    },
}
