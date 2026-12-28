import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { stdin, stdout } from 'node:process'
import { clearScreenDown, cursorTo, emitKeypressEvents, moveCursor, type Key } from 'node:readline'

const usb = '10.11.99.1'
const website = 'https://weft.page'
const plain = process.env.TERM === 'dumb'
const color = !plain && !Object.hasOwn(process.env, 'NO_COLOR')

type Choice = { label: string; detail?: string }

function keys<T>(onKey: (text: string, key: Key) => T | undefined, render: () => void): Promise<T | null> {
    return new Promise<T | null>(resolve => {
        const finish = (selected: T | null) => {
            stdin.off('keypress', keypress)
            stdin.off('end', end)
            resolve(selected)
        }
        const end = () => finish(null)
        function keypress(text: string = '', key: Key = {}) {
            if (key.ctrl && key.name === 'c') {
                process.exitCode = 130
                return finish(null)
            }
            if (key.ctrl && key.name === 'd') return finish(null)
            const selected = onKey(text, key)
            if (selected !== undefined) finish(selected)
        }
        stdin.on('keypress', keypress)
        stdin.once('end', end)
        render()
    })
}

function fit(text: string): string {
    const width = Math.max(1, (stdout.columns ?? 80) - 1)
    return text.length > width ? text.slice(0, width - 1) + '…' : text
}

async function choose(title: string, options: readonly Choice[]): Promise<number | null> {
    const controls = plain ? 'Press a number to choose, or Esc to go back.'
        : (stdout.columns ?? 80) < 52 ? '↑ ↓ select   Enter open   Esc back'
            : '↑ ↓ select   Enter open   1–' + options.length + ' choose   Esc back'
    let selected = 0
    let drawn = 0
    function draw() {
        if (drawn) {
            moveCursor(stdout, 0, -drawn)
            cursorTo(stdout, 0)
            clearScreenDown(stdout)
        }
        const rows = [fit(title), '', ...options.map(({ label }, index) => {
            const active = index === selected
            const line = fit(`  ${active && !plain ? '›' : ' '}  ${index + 1}. ${label}`)
            return active && color ? `\x1b[1;96m${line}\x1b[0m` : line
        }), '', fit(options[selected]?.detail ?? ''), fit(controls)]
        drawn = rows.length
        stdout.write(rows.join('\n') + '\n')
    }
    const answer = await keys<number | null>((text, key) => {
        if (key.name === 'escape') return null
        if (key.name === 'return' || key.name === 'enter') return selected
        const digit = Number(text)
        if (/^[1-9]$/.test(text) && digit <= options.length) return digit - 1
        if (!plain && (key.name === 'up' || key.name === 'down')) {
            selected = (selected + options.length + (key.name === 'up' ? -1 : 1)) % options.length
            draw()
        }
        return undefined
    }, draw)
    stdout.write('\n')
    return answer
}

async function readInput(prompt: string): Promise<string | null> {
    let value = ''
    let pasting = false
    let invalid = false
    try {
        return await keys<string | null>((text, key) => {
            if (key.name === 'paste-start') { pasting = true; return }
            if (key.name === 'paste-end') { pasting = false; return }
            if (key.name === 'escape' && !pasting) return null
            if (key.name === 'return' || key.name === 'enter') {
                if (!pasting) return invalid ? '\n' : value
                value += '\n'
                return
            }
            if (key.name === 'backspace' && !pasting && value) {
                value = value.slice(0, -1)
                stdout.write('\b \b')
                return
            }
            if (!text || key.ctrl || key.meta) return
            if (value.length + text.length > 2048 || /[^\t\P{Cc}]/u.test(text)) invalid = true
            else {
                value += text
                stdout.write(text)
            }
        }, () => {
            if (!plain) stdout.write('\x1b[?2004h')
            stdout.write(prompt)
        })
    } finally {
        if (!plain) stdout.write('\x1b[?2004l')
        stdout.write('\n')
    }
}

export async function installerMenu(): Promise<string[] | null> {
    const wasRaw = stdin.isRaw
    emitKeypressEvents(stdin)
    stdin.setRawMode(true)
    stdin.resume()
    try {
        return await selectAction()
    } finally {
        stdin.setRawMode(wasRaw)
        stdin.pause()
    }
}

function localPath(input: string | null): string | undefined {
    const path = input?.trim()
    if (!path || /[\r\n]/.test(path)) return
    return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

async function selectAction(): Promise<string[] | null> {
    for (;;) {
        const mac = process.platform === 'darwin'
        const action = await choose(mac ? 'weft' : 'weft  /  Tablet installer', [
            { label: 'Set up Weft', detail: 'Install and link your tablet.' },
            { label: 'Back up notebooks', detail: 'Preview or save the stock USB library.' },
            { label: 'Check connection', detail: `Run the tablet checks over USB at ${usb}.` },
            ...(mac ? [{ label: 'Open notes on this Mac', detail: 'Use the reMarkable desktop app without installing on the tablet.' }] : []),
            { label: 'Exit' },
        ])
        if (action === null || action === (mac ? 4 : 3)) return null
        if (action === 3) return ['mac']
        if (action === 2) return ['doctor']
        if (action === 0) {
            const next = await choose('Install on a tablet connected over USB', [
                { label: 'Back' },
                { label: 'New or reset tablet', detail: 'Sign in to Weft on this computer to connect your library.' },
                { label: 'Reinstall Weft', detail: 'Keep the profile already on this tablet.' },
            ])
            if (next === 1 || next === 2) {
                const args = next === 1 ? ['setup', '--connect', website] : ['setup']
                // Source setup locates its own build. The npm bundle ships only the CLI.
                if (import.meta.url.endsWith('.ts')) return args
                stdout.write('Build the tablet companion for your model. The npm package does not include it.\n' +
                    website + '/docs/self-hosting#build-the-tablet-companion\n')
                const path = localPath(await readInput('Path to rmsyncd (Enter goes back): '))
                if (path) return [...args, '--companion', resolve(path)]
            }
            if (process.exitCode) return null
        } else {
            const next = await choose('Back up notebooks', [
                { label: 'Preview files over USB', detail: 'List available notebooks and reported sizes.' },
                { label: 'Save to a new folder', detail: 'Choose the folder for the notebook archives.' },
                { label: 'Back' },
            ])
            if (next === 0) return ['backup', '--dry-run']
            if (next === 1) {
                const output = localPath(await readInput('New folder (Enter goes back): '))
                if (output) return ['backup', '--output=' + output]
            }
            if (process.exitCode) return null
        }
    }
}
