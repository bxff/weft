import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cli = join(import.meta.dir, '../src/cli.ts')
const legacy = JSON.stringify({ url: 'https://old.example', token: 'old-test-token' })
const token = 'new-test-token'
const args = ['link', '--cloud', 'https://new.example///', '--token', token]

test.each([
    'success', 'restart', 'health', 'unlinked-health', 'active-check',
    'partial-upload', 'signal', 'lock-busy', 'replace-fails', 'restore-fails', 'no-service', 'dry-run', 'encrypted', 'directory', 'history',
])('link changes the config only after a complete upload and rolls back failed activation (%s)', scenario => {
    const dir = mkdtempSync(join(tmpdir(), 'weft-relink-'))
    const path = (name: string) => join(dir, name)
    try {
        const config = path('home/root/weft/cloud.json')
        const previouslyLinked = scenario !== 'unlinked-health'
        mkdirSync(path('home/root/weft'), { recursive: true })
        mkdirSync(path('run'))
        const old = scenario === 'encrypted' ? JSON.stringify({ encrypted: [{ key: 'private-test-key' }] })
            : scenario === 'directory' ? '{"d\\u0069rectory":{"key":"private-test-key"}}' : legacy
        if (scenario === 'history') mkdirSync(path('home/root/weft/history-' + 'ab'.repeat(16)))
        if (previouslyLinked) writeFileSync(config, old, { mode: 0o600 })
        if (scenario === 'lock-busy') mkdirSync(path('run/weft-setup-activation.busy'))
        // Keep the fake tablet independent of tools installed on the runner.
        for (const tool of ['cat', 'cp', 'grep', 'mkdir', 'mktemp', 'rm', 'rmdir', 'sed']) {
            symlinkSync(Bun.which(tool)!, path(tool))
        }
        const mock = (name: string, script: string) => writeFileSync(path(name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
        mock('journalctl', "echo 'cloud: sync loop active -> https://new.example'")
        mock('mv', `
if [ "$CASE" = replace-fails ]; then exit 1; fi
exec "${Bun.which('mv')!}" "$@"
`)
        mock('ssh', `
printf '%s\\n' "$@" >> "$TABLET/ssh.log"
case "$1" in -fNM|-O) exit 0 ;; esac
for arg do remote=$arg; done
remote=$(printf '%s' "$remote" | sed \
    -e "s|/home/root/|$TABLET/home/root/|g" \
    -e "s|/run/weft-setup-activation|$TABLET/run/weft-setup-activation|g")
if [ "$CASE" = partial-upload ]; then
    printf '{"partial":' | /bin/sh -c "$remote"
else
    /bin/sh -c "$remote"
fi
`)
        mock('systemctl', `
printf '%s\\n' "$*" >> "$TABLET/service.log"
case "$*" in
    "is-active weft.service")
        case "$CASE" in
            unlinked-health) echo inactive; exit 3 ;;
            no-service) echo unknown; exit 4 ;;
            *) echo active ;;
        esac ;;
    "is-active --quiet weft.service")
        if [ "$CASE" = active-check ] && [ ! -f "$TABLET/first-active-check" ]; then
            printf '' > "$TABLET/first-active-check"; exit 1
        fi ;;
    "restart weft.service")
        if [ ! -f "$TABLET/first-restart" ]; then
            printf '' > "$TABLET/first-restart"
            case "$CASE" in restart|restore-fails) exit 1 ;; esac
        elif [ "$CASE" = restore-fails ]; then exit 1
        fi ;;
    "stop weft.service") ;;
    *) exit 42 ;;
esac
`)
        mock('sleep', 'if [ "$CASE" = signal ]; then kill -TERM "$PPID"; fi')
        mock('wget', `
test "$*" = '-q -O- http://127.0.0.1:9000/api/health' || exit 42
case "$CASE" in *health) exit 1 ;; esac
`)

        const result = Bun.spawnSync([process.execPath, cli, ...args, ...(scenario === 'dry-run' ? ['--dry-run'] : [])], {
            env: { ...process.env, PATH: dir, CASE: scenario, TABLET: dir, RM_SSH_PASS: '' },
        })
        const output = result.stdout.toString() + result.stderr.toString()
        const log = (name: string) => existsSync(path(name)) ? readFileSync(path(name), 'utf8') : ''
        const service = log('service.log')
        expect(output).not.toContain(token)
        expect(output).not.toContain('old-test-token')
        expect(log('ssh.log')).not.toContain(token)
        expect(output).not.toContain('mirrors to')
        if (scenario === 'success') {
            expect(result.exitCode).toBe(0)
            expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({ url: 'https://new.example', token })
            expect(statSync(config).mode & 0o777).toBe(0o600)
            expect(output).toContain('The Weft service is running on the tablet.')
            expect(output).toContain('Relay connection and notebook sync were not checked.')
            expect(service.match(/restart weft.service/g)).toHaveLength(1)
        } else if (scenario === 'dry-run') {
            expect(result.exitCode).toBe(0)
            expect(output).toContain('Nothing changed.')
            expect(existsSync(path('ssh.log'))).toBe(false)
            expect(readFileSync(config, 'utf8')).toBe(old)
        } else {
            expect(result.exitCode).toBe(1)
            expect(output).not.toContain('Link configuration updated.')
            if (previouslyLinked) expect(readFileSync(config, 'utf8')).toBe(old)
            else expect(existsSync(config)).toBe(false)
            if (scenario === 'restore-fails') expect(output).toContain('Link rollback was incomplete.')
            if (scenario === 'unlinked-health') expect(service).toContain('stop weft.service')
            if (['restart', 'health', 'active-check', 'signal', 'restore-fails'].includes(scenario)) {
                expect(service.match(/restart weft.service/g)).toHaveLength(2)
            }
            if (['encrypted', 'directory', 'history'].includes(scenario)) {
                expect(output).toContain('encrypted notebooks')
                expect(output).not.toContain('private-test-key')
                expect(service).toBe('')
            }
            if (scenario === 'partial-upload') expect(output).toContain('upload was interrupted')
            if (scenario === 'lock-busy') expect(output).toContain('Could not lock setup activation')
            if (['partial-upload', 'lock-busy', 'no-service', 'replace-fails'].includes(scenario)) {
                expect(service).not.toContain('restart')
            }
        }
        const stages = readdirSync(path('home/root/weft')).filter(name => name.startsWith('link-stage.'))
        expect(stages).toHaveLength(scenario === 'restore-fails' ? 1 : 0)
        expect(existsSync(path('run/weft-setup-activation.busy'))).toBe(scenario === 'lock-busy')
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
})

test.each([
    ['https://user:pass@relay.example', token],
    ['https://relay.example?', token],
    ['https://relay.example?key=private', token],
    ['https://relay.example#', token],
    ['https://relay.example#private', token],
    ['not-a-relay', token],
    ['https://relay.example', 'bad token'],
    ['https://relay.example', 'bad\nheader: value'],
])('invalid link options fail without opening SSH', (url, invalidToken) => {
    const result = Bun.spawnSync([process.execPath, cli, 'link', '--cloud', url, '--token', invalidToken], {
        env: { ...process.env, PATH: '/no-tablet-tools' },
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain('Nothing changed.')
    expect(result.stderr.toString()).not.toContain(url)
    expect(result.stdout.toString()).toBe('')
})
