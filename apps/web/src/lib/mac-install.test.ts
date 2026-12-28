import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { macInstall, macInstaller } from './mac-install'

const arm = '1'.repeat(64)
const intel = '2'.repeat(64)
const version = `mac-v1.2.3:${arm}:${intel}`
const local = `http://localhost:5280/arm64/${arm}`
const template = readFileSync(new URL('../routes/mac.sh/installer.sh', import.meta.url), 'utf8')

test('only a staged loopback build changes the command copied from the homepage', () => {
    expect(macInstall().origin).toBe('https://weft.page')
    expect(macInstall(version).origin).toBe('https://weft.page')
    expect(macInstall(local).origin).toBe('http://localhost:5280')
    expect(macInstaller(template)).toBe(template)
    for (const value of [
        version + '\n', version + '; echo', version.slice(0, -1), local.replace(':5280', ':65536'),
        local.replace('localhost', 'example.org'), local.replace('localhost', 'localhost.example.org'),
        local.replace('arm64', 'other'), local + '?next=1',
    ]) expect(() => macInstall(value)).toThrow()
})

// Exercise the actual piped shell on Linux CI too. Record the chosen URL and
// stop before extraction. No app, signing identity or user library is needed.
test('the installer chooses one package, verifies it and leaves other apps alone', () => {
    const home = mkdtempSync(join(tmpdir(), 'weft mac '))
    const apps = join(home, 'Applications')
    const bin = join(home, 'bin')
    const stub = (cmd: string, body: string) => writeFileSync(join(bin, cmd), '#!/bin/sh\n' + body + '\n', { mode: 0o700 })
    const run = (release: string, arch = 'arm64') => spawnSync('/bin/sh', [], {
        input: macInstaller(template, release), encoding: 'utf8',
        env: { HOME: home, PATH: bin + ':/usr/bin:/bin', ARCH: arch },
    })
    try {
        mkdirSync(bin)
        stub('uname', 'if [ "$1" = -s ]; then echo Darwin; else echo "$ARCH"; fi')
        stub('id', 'echo 501')
        stub('curl', 'while [ "$1" != "-o" ]; do url=$1; shift; done; echo "$url" >&2; echo incomplete > "$2"')
        stub('ditto', 'echo extracted > "$HOME/unexpected"; exit 1')
        stub('open', 'echo opened > "$HOME/unexpected"; exit 1')
        for (const [release, cpu, digest, base] of [
            [version, 'arm64', arm, 'https://github.com/bxff/weft/releases/download/mac-v1.2.3'],
            [version, 'x86_64', intel, 'https://github.com/bxff/weft/releases/download/mac-v1.2.3'],
            [local, 'arm64', arm, 'http://localhost:5280'],
        ] as const) {
            const failed = run(release, cpu)
            expect(failed.status).toBe(1)
            expect(failed.stderr).toContain(`${base}/Try-Weft-${cpu}-${digest}.zip`)
            expect(failed.stderr).toContain('checksum')
            expect(readdirSync(apps)).toEqual([])
        }
        expect(run(local, 'x86_64').stderr).toContain('different Mac processor')
        expect(run(version, 'unknown').stderr).toContain('Apple silicon and Intel')
        const app = join(apps, 'Try Weft.app')
        writeFileSync(app, 'existing')
        expect(run(version).stderr).toContain('Leaving it untouched')
        expect(readFileSync(app, 'utf8')).toBe('existing')
        rmSync(app)
        symlinkSync(bin, app)
        expect(run(version).stderr).toContain('Leaving it untouched')
        expect(readdirSync(home)).not.toContain('unexpected')
    } finally {
        rmSync(home, { recursive: true, force: true })
    }
})
