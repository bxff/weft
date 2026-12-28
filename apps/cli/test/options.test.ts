import { expect, test } from 'bun:test'
import { join } from 'node:path'

const cli = join(import.meta.dir, '../src/cli.ts')

function run(...args: string[]) {
    return Bun.spawnSync([process.execPath, cli, 'setup', ...args])
}

test.each(['setup', 'doctor', 'uninstall'])('%s help exits before opening a tablet connection', command => {
    for (const flag of ['-h', '--help']) {
        const result = Bun.spawnSync([process.execPath, cli, command, '--dry-run', flag])
        expect(result.exitCode).toBe(0)
        expect(result.stderr.toString()).toBe('')
        const output = result.stdout.toString()
        expect(output).toStartWith(`Usage: weft ${command} `)
        expect(output).not.toContain('ssh ')
        if (command === 'setup') expect(output).toContain('--release TAG --no-auto-reinstall')
    }
})

test('a password that looks like an option stays a value and is redacted', () => {
    const result = run('--dry-run', '--password=--no-auto-reinstall')
    expect(result.exitCode).toBe(0)
    const output = result.stdout.toString()
    expect(output).toContain('auto-reinstall=on')
    expect(output).toContain('sshpass -p [redacted]')
    expect(output).not.toContain('--no-auto-reinstall')
})

test('separate values still work and an explicit opt-out disables auto-reinstall', () => {
    const result = run('--dry-run', '--password', 'test-tablet-password', '--no-auto-reinstall')
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).toContain('auto-reinstall=off')
    expect(result.stdout.toString()).not.toContain('test-tablet-password')
})

test('a missing option value fails before setup', () => {
    const result = run('--dry-run', '--token')
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain('Invalid installer options')
    expect(result.stdout.toString()).toBe('')
})

test('setup rejects the retired import option before opening SSH', () => {
    const result = run('--dry-run', '--profile', 'tablet.json', '--from-v1', 'a'.repeat(64))
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain('Invalid installer options')
    expect(result.stdout.toString()).toBe('')
})

test('setup refuses old credentials before opening SSH', () => {
    const result = run('--dry-run', '--cloud', 'https://relay.example', '--token', 'test-device-token')
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain('setup --profile')
    expect(result.stderr.toString()).not.toContain('test-device-token')
    expect(result.stdout.toString()).toBe('')
})

test('setup validates the site and companion and dry run never starts linking', () => {
    const dry = run('--dry-run', '--connect', 'https://weft.page')
    expect(dry.exitCode).toBe(0)
    expect(dry.stdout.toString()).toContain('cloud=encrypted')
    expect(dry.stdout.toString()).not.toContain('tablet-connect=')
    for (const url of ['http://weft.page', 'https://user@example.org', 'https://weft.page/settings']) {
        expect(run('--dry-run', '--connect', url).exitCode).toBe(1)
    }
    for (const extra of ['--profile', '--paired-profile', '--companion']) {
        expect(run('--dry-run', '--connect', 'https://weft.page', extra, '/does/not/exist').exitCode).toBe(1)
    }
})
