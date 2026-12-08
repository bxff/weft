import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const wrapper = readFileSync(new URL('../../../device/installer/paired-window.sh', import.meta.url), 'utf8')
const doc = '38bd167c-6889-463d-ab1a-ea34d927c761'
const page = '474d6443-b8eb-4268-a9b5-fe504801ec24'
const scratch: string[] = []
afterEach(() => {
    for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true })
})

const manager = `
import { appendFileSync, lstatSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const root = process.env.MOCK_ROOT
const base = join(root, 'paired')
const state = join(root, 'service-state.json')
const runtime = join(root, 'runtime')
const window = 'weft-paired-window.service'
const exchange = 'weft-closed-page-exchange.service'
const [command, ...args] = process.argv.slice(2)
const units = JSON.parse(readFileSync(state, 'utf8'))
const files = ['xochitl.service', 'rm-sync.service', 'weft.service']
function receipt(message) {
    appendFileSync(join(root, 'events'), message + '\\n')
}
function masked(unit) {
    const mask = join(runtime, unit)
    try { return readlinkSync(mask) === '/dev/null' } catch { return false }
}
function phase(name) {
    return Bun.spawnSync([join(base, 'paired-window.sh'), name], {
        env: { ...process.env, INVOCATION_ID: 'test-instance' },
        stdout: 'inherit', stderr: 'inherit',
    }).exitCode
}
switch (command) {
    case 'runner': {
        receipt(JSON.stringify(args))
        if (phase('fence') !== 0) {
            phase('restore')
            process.exit(1)
        }
        if (!files.every(masked)) process.exit(22)
        receipt('coordinator ran with all writers fenced')
        if (process.env.COORDINATOR_KILLED) {
            units['xochitl.service'].active = false
            units['rm-sync.service'].active = false
            units[exchange] = { active: true, pid: 314 }
            writeFileSync(state, JSON.stringify(units))
        }
        const restored = phase('restore')
        process.exit(restored || (process.env.COORDINATOR_KILLED ? 137 : 0))
        break
    }
    case 'owner':
        console.log('   uint32 ' + (process.env.FOREIGN_OWNER ? 713 : units['rm-sync.service'].pid))
        break
    case 'stat': {
        const info = lstatSync(args.at(-1))
        if (args[1] === '%d') console.log(info.dev)
        else if (args[1] === '%a:%u') console.log((info.mode & 0o777).toString(8) + ':' + info.uid)
        else console.log(info.dev + ':' + info.ino)
        break
    }
    case 'systemctl': {
        const [verb, opts, ...rest] = args
        if (verb === 'show') {
            const unit = args.at(-1)
            const row = units[unit]
            const props = {
                ActiveState: row?.active ? 'active' : 'inactive',
                LoadState: row ? 'loaded' : 'not-found',
                KillMode: 'control-group',
                MainPID: row?.active ? row.pid : 0,
                ControlPID: 0,
                UnitFileState: masked(unit) ? 'masked-runtime' : row?.fileState ?? '',
                InvocationID: unit === window ? 'test-instance' : '',
            }
            for (const key of opts.split('=')[1].split(',')) {
                console.log(rest.includes('--value') ? props[key] : key + '=' + props[key])
            }
        } else if (verb === 'start' || verb === 'stop') {
            if (verb === 'stop' && !files.every(masked) && !units['weft.service']?.fileState?.startsWith('masked'))
                process.exit(23)
            if (verb === 'start' && (masked('xochitl.service') || masked('rm-sync.service') ||
                (!masked('weft.service') && !units['weft.service']?.fileState?.startsWith('masked')))) process.exit(24)
            receipt(verb + ' ' + rest.join(' '))
            for (const unit of rest) if (units[unit]) units[unit].active = verb === 'start'
            writeFileSync(state, JSON.stringify(units))
        }
        break
    }
}
`

function setup(overrides: Record<string, string> = {}, legacy?: { active: boolean; pid: number; fileState: string }) {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'paired-window-test-')))
    scratch.push(dir)
    const base = join(dir, 'paired')
    const runtime = join(dir, 'runtime')
    const state = join(dir, 'state')
    mkdirSync(base)
    mkdirSync(runtime)
    const shell = join(base, 'paired-window.sh')
    writeFileSync(shell, wrapper
        .replace('/home/root/weft/paired\n', base + '\n')
        .replace('/home/root/weft/closed-page-exchange\n', join(dir, 'journal') + '\n')
        .replace('/run/weft-paired-window\n', state + '\n')
        .replace('/run/systemd/system\n', runtime + '\n')
        .replace('/etc/systemd/system /run/systemd/system /usr/lib/systemd/system /lib/systemd/system', runtime),
    { mode: 0o700 })
    writeFileSync(join(dir, 'manager.js'), manager)
    for (const [name, command] of [
        ['systemd-run', 'runner'], ['systemctl', 'systemctl'], ['dbus-send', 'owner'], ['stat', 'stat'],
    ]) {
        writeFileSync(join(dir, name!), '#!/bin/sh\nexec "$MOCK_BUN" "$MOCK_ROOT/manager.js" ' + command + ' "$@"\n', { mode: 0o700 })
    }
    writeFileSync(join(dir, 'timeout'), '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o700 })
    writeFileSync(join(dir, 'events'), '')
    for (const binary of ['weft', 'rmsyncd']) {
        writeFileSync(join(base, binary), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    }
    const statusFile = join(dir, 'service-state.json')
    writeFileSync(statusFile, JSON.stringify({
        'xochitl.service': { active: true, pid: 23, fileState: 'enabled' },
        'rm-sync.service': { active: true, pid: 42, fileState: 'static' },
        'weft.service': legacy,
    }))
    const env = { ...process.env, PATH: dir + ':' + process.env.PATH,
        MOCK_ROOT: dir, MOCK_BUN: process.execPath, ...overrides }
    return {
        dir, state, runtime, base,
        run: (...args: string[]) => Bun.spawnSync([shell, ...args], { env, stdout: 'pipe', stderr: 'pipe' }),
        events: () => readFileSync(join(dir, 'events'), 'utf8').trim().split('\n').filter(Boolean),
        status: () => JSON.parse(readFileSync(statusFile, 'utf8')),
    }
}

test('no tablet fence without explicit closure attestation and valid page coordinates', () => {
    const tablet = setup()
    expect(tablet.run(doc, page).exitCode).toBe(1)
    expect(tablet.run('--editor-closed', 'not a UUID', page).exitCode).toBe(1)
    expect(tablet.events()).toEqual([])
    expect(existsSync(tablet.state)).toBe(false)
})

test('one bounded supervised unit preserves stock ownership and never starts Weft', () => {
    const tablet = setup()
    const result = tablet.run('--editor-closed', doc, page, '--enroll')
    expect(result.stderr.toString()).toBe('')
    expect(result.exitCode).toBe(0)
    const [argumentsJson, ...events] = tablet.events()
    expect(JSON.parse(argumentsJson!)).toEqual([
        '--unit=weft-paired-window.service', '--service-type=exec', '--wait', '--pipe', '--collect',
        '--property=TimeoutStartSec=45s', '--property=RuntimeMaxSec=120s',
        '--property=TimeoutStopSec=60s', '--property=KillMode=control-group',
        '--property=ExecStartPre=' + tablet.base + '/paired-window.sh fence',
        '--property=ExecStopPost=' + tablet.base + '/paired-window.sh restore',
        tablet.base + '/weft', 'sync-closed-page', '--document', doc, '--page', page, '--enroll',
    ])
    expect(events).toEqual([
        'stop xochitl.service rm-sync.service',
        'coordinator ran with all writers fenced',
        'start xochitl.service rm-sync.service',
    ])
    expect(tablet.status()['rm-sync.service'].active).toBe(true)
    expect(tablet.status()['weft.service']).toBeUndefined()
    expect(existsSync(tablet.state)).toBe(false)
})

test('a killed coordinator stops its independent writer before restoring stock', () => {
    const tablet = setup({ COORDINATOR_KILLED: 'yes' })
    const result = tablet.run('--editor-closed', doc, page)
    expect(result.exitCode).toBe(137)
    expect(tablet.events().slice(1)).toEqual([
        'stop xochitl.service rm-sync.service',
        'coordinator ran with all writers fenced',
        'stop weft-closed-page-exchange.service',
        'start xochitl.service rm-sync.service',
    ])
    expect(tablet.status()['weft-closed-page-exchange.service'].active).toBe(false)
    expect(existsSync(tablet.state)).toBe(false)
})

test('a failed partial fence drops only its own runtime mask and never stops stock', () => {
    const tablet = setup()
    const foreign = join(tablet.runtime, 'rm-sync.service')
    symlinkSync('/foreign', foreign)
    const result = tablet.run('--editor-closed', doc, page)
    expect(result.stderr.toString()).toContain('A pre-existing runtime override')
    expect(result.exitCode).toBe(1)
    expect(tablet.events().slice(1)).toEqual([])
    expect(existsSync(tablet.state)).toBe(false)
    expect(readlinkSync(foreign)).toBe('/foreign')
    expect(existsSync(join(tablet.runtime, 'xochitl.service'))).toBe(false)
})

test('legacy Weft ownership and an unrelated D-Bus owner refuse migration', () => {
    const legacy = setup({}, { active: true, pid: 50, fileState: 'enabled' })
    expect(legacy.run('--editor-closed', doc, page).stderr.toString()).toContain('cannot migrate')
    const foreign = setup({ FOREIGN_OWNER: 'yes' })
    expect(foreign.run('--editor-closed', doc, page).stderr.toString()).toContain('D-Bus name')
    expect(legacy.events().slice(1)).toEqual([])
    expect(foreign.events().slice(1)).toEqual([])
    expect(existsSync(legacy.state)).toBe(false)
    expect(existsSync(foreign.state)).toBe(false)
})

test('refuses a symlink journal before taking any writer mask', () => {
    const tablet = setup()
    const misplaced = join(tablet.dir, 'other')
    mkdirSync(misplaced, { mode: 0o700 })
    symlinkSync(misplaced, join(tablet.dir, 'journal'))
    const result = tablet.run('--editor-closed', doc, page)
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain('private, canonical closed-page journal')
    expect(tablet.events().slice(1)).toEqual([])
    expect(existsSync(tablet.state)).toBe(false)
})
