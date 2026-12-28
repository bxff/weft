import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { macOrigin } from './mac-install'

const local = 'http://localhost:5280'
const template = readFileSync(new URL('../routes/mac.sh/installer.sh', import.meta.url), 'utf8')

test('only a staged loopback build changes the command copied from the homepage', () => {
    expect(macOrigin()).toBe('https://weft.page')
    expect(macOrigin(local)).toBe(local)
    expect(macOrigin('http://127.0.0.1:65535')).toBe('http://127.0.0.1:65535')
    for (const value of [
        local + '\n', local + '; echo', local.replace(':5280', ':0'), local.replace(':5280', ':65536'),
        local.replace('localhost', 'example.org'), local.replace('localhost', 'localhost.example.org'),
        local + '/mac.sh', local + '?next=1', local + '@example.org',
    ]) expect(() => macOrigin(value)).toThrow()
})

// Run the real pipe on Linux CI too. Simulate only the macOS tools and
// downloads. Stop before invoking anything from the test archives.
test('start on localhost only after verifying both downloads', () => {
    const home = mkdtempSync(join(tmpdir(), 'weft mac '))
    const bin = join(home, 'bin')
    const cache = join(home, 'Library/Application Support/page.weft.mac')
    const archive = createHash('sha256').update('sample version\n').digest('hex')
    const script = template.replace("archive=''", "archive='" + archive + "'")
    const stub = (cmd: string, body: string) => writeFileSync(join(bin, cmd), '#!/bin/sh\n' + body + '\n', { mode: 0o700 })
    const run = (input: string, cpu = 'arm64', first = 'incomplete') => spawnSync('/bin/sh', [], {
        input, encoding: 'utf8', timeout: 5_000,
        env: { HOME: home, PATH: bin + ':/usr/bin:/bin', ARCH: cpu, FIRST: first },
    })
    try {
        mkdirSync(bin)
        stub('uname', 'if [ "$1" = -s ]; then echo Darwin; else echo "$ARCH"; fi')
        stub('id', 'echo 501')
        stub('curl', [
            'while [ "$#" -ge 2 ] && [ "$1" != "-o" ]; do url=$1; shift; done',
            'echo "$url" >&2',
            'case "$url" in *.zip) echo "$FIRST" > "$2";; *) echo incomplete > "$2";; esac',
        ].join('\n'))
        stub('ditto', 'echo extracting >&2')
        stub('tar', 'echo unexpected > "$HOME/unexpected"; exit 1')
        expect(run(template).stderr).toContain('Mac download is missing')
        expect(run(script, 'unknown').stderr).toContain('Apple silicon and Intel')
        expect(run(script.slice(0, script.lastIndexOf('\nmain '))).stdout).toBe('')
        for (const origin of [macOrigin(), local]) {
            const failed = run(script.replace(macOrigin(), origin))
            expect(failed.status).toBe(1)
            expect(failed.stderr).toContain(origin + '/weft-mac-' + archive + '.zip')
            expect(failed.stderr).toContain('checksum')
            expect(failed.stderr).not.toContain('extracting')
            expect(readdirSync(cache)).toEqual([])
        }
        for (const [machine, cpu] of [['arm64', 'arm64'], ['x86_64', 'x64']]) {
            const failed = run(script, machine, 'sample version')
            expect(failed.status).toBe(1)
            expect(failed.stderr).toContain('extracting')
            expect(failed.stderr).toContain('https://nodejs.org/dist/')
            expect(failed.stderr).toContain('-darwin-' + cpu + '.tar.gz')
            expect(failed.stderr).toContain('checksum')
            expect(readdirSync(cache)).toEqual([archive])
        }
        const entry = join(cache, archive)
        writeFileSync(entry, 'damaged')
        expect(run(script).stderr).not.toContain('extracting')
        rmSync(entry)
        mkdirSync(entry)
        expect(run(script).stderr).toContain('download cache')
        rmSync(entry, { recursive: true })
        symlinkSync(bin, entry)
        expect(run(script).stderr).toContain('linked download')
        expect(readdirSync(home)).toEqual(expect.arrayContaining(['bin', 'Library']))
        expect(readdirSync(home)).not.toContain('Applications')
        expect(readdirSync(home)).not.toContain('unexpected')
        expect(readdirSync(home)).not.toContain('.local')
        expect(readdirSync(home)).not.toContain('.zshrc')
    } finally {
        rmSync(home, { recursive: true, force: true })
    }
})

test('try-weft reuses verified downloads without replacing other commands or adding duplicate shortcuts', () => {
    const home = mkdtempSync(join(tmpdir(), 'weft trial '))
    const bin = join(home, 'bin')
    const legacy = join(home, 'Library/Caches/page.weft.mac')
    const profile = join(home, '.zshrc')
    const target = join(home, '.local/bin/try-weft')
    const cache = join(home, 'Library/Application Support/page.weft.mac')
    const checksum = (bytes: string) => createHash('sha256').update(bytes).digest('hex')
    const raw = template.replace(/arm64; digest=[0-9a-f]{64}/, 'arm64; digest=' + checksum('node'))
    const script = raw.replace("archive=''", "archive='" + checksum('zip') + "'")
    const stub = (cmd: string, body: string) => writeFileSync(join(bin, cmd), '#!/bin/sh\n' + body + '\n', { mode: 0o700 })
    const env = { HOME: home, SHELL: '/bin/zsh', PATH: bin + ':/usr/bin:/bin' }
    const run = (input: string, path = env.PATH) => spawnSync('/bin/sh', [], {
        input, encoding: 'utf8', timeout: 5_000, env: { ...env, PATH: path },
    })
    try {
        mkdirSync(bin)
        mkdirSync(legacy, { recursive: true })
        writeFileSync(profile, '# keep this line')
        writeFileSync(join(home, 'template'), raw)
        for (const bytes of ['node', 'zip']) writeFileSync(join(legacy, checksum(bytes)), bytes)
        stub('uname', 'if [ "$1" = -s ]; then echo Darwin; else echo arm64; fi')
        stub('id', 'echo 501')
        stub('curl', 'echo download >> "$HOME/unexpected"; exit 1')
        stub('ditto', 'mkdir "$4/payload" && cp "$HOME/template" "$4/payload/try-weft"')
        stub('tar', 'mkdir "$4/bin" && cp "$HOME/bin/runtime" "$4/bin/node"')
        stub('codesign', 'exit 0')
        stub('runtime', 'echo "local session $2"')
        expect(run(script).stdout).toContain('Next time')
        expect(readFileSync(target, 'utf8')).toBe(script)
        for (const bytes of ['node', 'zip']) {
            expect(readFileSync(join(legacy, checksum(bytes)), 'utf8')).toBe(bytes)
            expect(readFileSync(join(cache, checksum(bytes)), 'utf8')).toBe(bytes)
        }
        rmSync(legacy, { recursive: true })
        expect(run(script).status).toBe(0)
        const rc = readFileSync(profile, 'utf8')
        expect(rc.startsWith('# keep this line\n')).toBe(true)
        expect(rc.match(/alias try-weft=/g)).toHaveLength(1)
        expect(run('. "$HOME/.zshrc"\ntry-weft --read-only\n').stdout).toBe('local session --read-only\n')
        rmSync(profile)
        expect(run(script, home + '/.local/bin:' + env.PATH).status).toBe(0)
        expect(readdirSync(home)).not.toContain('.zshrc')
        const zip = join(cache, checksum('zip'))
        writeFileSync(zip, 'damage')
        expect(run('"$HOME/.local/bin/try-weft"').stderr).toContain('Missing or damaged installation')
        expect(readdirSync(home)).not.toContain('unexpected')
        writeFileSync(zip, 'zip')
        writeFileSync(target, 'another tool')
        expect(run(script).stdout).toContain('local session')
        expect(readFileSync(target, 'utf8')).toBe('another tool')
        expect(readdirSync(home)).not.toContain('.zshrc')
        rmSync(join(cache, checksum('zip')))
        expect(run(script).stderr).toContain('run the install command')
    } finally {
        rmSync(home, { recursive: true, force: true })
    }
})
