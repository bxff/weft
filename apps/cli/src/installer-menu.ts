import { isIP } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { stdin, stdout } from 'node:process'
import { clearScreenDown, cursorTo, emitKeypressEvents, moveCursor, type Key } from 'node:readline'

const usb = '10.11.99.1'
const website = 'https://weft.page/install'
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

async function readInput(prompt: string, hidden = false): Promise<string | null> {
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
                if (!hidden) stdout.write('\b \b')
                return
            }
            if (!text || key.ctrl || key.meta) return
            if (value.length + text.length > 2048 || /[^\t\P{Cc}]/u.test(text)) invalid = true
            else {
                value += text
                if (!hidden) stdout.write(text)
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

export function setupCommand(source: string) {
    if (/[\r\n]/.test(source.trim())) return null
    const [runner, ...invocation] = source.trim().split(/[ \t]+/)
    if (runner === 'bunx' && invocation[0] === '--bun') invocation.shift()
    const [pkg, command, ...args] = invocation
    if (!['bunx', 'npx'].includes(runner ?? '') || pkg !== '@bxff/weft' || command !== 'setup') return null
    const fields = new Map<string, string>()
    let reinstall = true
    for (let i = 0; i < args.length; i++) {
        const option = args[i]!
        if (option === '--no-auto-reinstall' && reinstall) { reinstall = false; continue }
        if (!['--host', '--cloud', '--token', '--store-timeout'].includes(option) || fields.has(option)) return null
        const value = args[++i]
        if (!value || value.startsWith('-')) return null
        fields.set(option, value)
    }
    const host = fields.get('--host')
    if (!host?.startsWith('root@')) return null
    const address = host.slice(5)
    const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
    if (address.length > 253 || (isIP(address) !== 4 && !address.split('.').every(label => dnsLabel.test(label)))) return null
    const relay = fields.get('--cloud')
    const cloud = relay && URL.canParse(relay) ? new URL(relay) : null
    if (!cloud || !['http:', 'https:'].includes(cloud.protocol) || cloud.username || cloud.password || /[?#]/.test(cloud.href)) return null
    if (!/^chd_[a-f0-9]{32}$/.test(fields.get('--token') ?? '')) return null
    const flush = fields.get('--store-timeout') ?? '500'
    if (!/^\d+$/.test(flush) || !Number.isSafeInteger(Number(flush)) || Number(flush) < 500) return null
    return { host, relay: cloud.href.replace(/\/+$/, ''), reinstall, flush: Number(flush), args: ['setup', ...args] }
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

async function selectAction(): Promise<string[] | null> {
    for (;;) {
        const action = await choose('weft  /  Tablet installer', [
            { label: 'Set up Weft', detail: 'Install and link your tablet.' },
            { label: 'Back up notebooks', detail: 'Preview or save the stock USB library.' },
            { label: 'Check connection', detail: `Run the tablet checks over USB at ${usb}.` },
            { label: 'Exit' },
        ])
        if (action === null || action === 3) return null
        if (action === 2) return ['doctor']
        if (action === 0) {
            stdout.write(`Get your account’s setup command at ${website}\n`)
            const source = await readInput('Paste the setup command, then press Enter. The command stays hidden.\n', true)
            if (process.exitCode) return null
            if (source === null || source === '') continue
            const setup = setupCommand(source)
            if (!setup) {
                stdout.write('That command could not be read. Copy the complete command from the setup page.\n\n')
                continue
            }
            const values = [
                ['Tablet', setup.host], ['Relay', setup.relay],
                ['Reinstall after updates', setup.reinstall ? 'On' : 'Off'],
                ['Tablet save interval', `${setup.flush} ms`],
            ] as const
            const align = (stdout.columns ?? 80) >= 64 ? 25 : 0
            stdout.write('Setup preview\n' + values.map(([label, value]) => `  ${label.padEnd(align)}  ${value}`).join('\n') +
                '\n\nBefore installing on Paper Pro, back up your notebooks\nand finish Developer mode.\n\n')
            // Default to Back so a trailing Enter cannot start an install.
            const next = await choose('Ready to install?', [{ label: 'Back' }, { label: 'Install on tablet' }])
            if (next === 1) return setup.args
            if (process.exitCode) return null
        } else {
            const next = await choose('Back up notebooks', [
                { label: 'Preview files over USB', detail: 'List available notebooks and reported sizes.' },
                { label: 'Save to a new folder', detail: 'Choose the folder for the notebook archives.' },
                { label: 'Back' },
            ])
            if (next === 0) return ['backup', '--dry-run']
            if (next === 1) {
                const output = (await readInput('New folder (Enter goes back): '))?.trim()
                if (output && !/[\r\n]/.test(output)) {
                    return ['backup', '--output=' + (output.startsWith('~/') ? join(homedir(), output.slice(2)) : output)]
                }
            }
            if (process.exitCode) return null
        }
    }
}
