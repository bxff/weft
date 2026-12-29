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
        const node = checksum(readFileSync(join(bin, 'runtime'), 'utf8'))
        expect(readFileSync(target, 'utf8')).toBe(script.replace("node_hash=''", "node_hash='" + node + "'"))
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

test('a verified update replaces an old Weft pin, preserves drafts and reopens offline without unpacking Node', () => {
    const home = mkdtempSync(join(tmpdir(), 'weft update '))
    const bin = join(home, 'bin')
    const target = join(home, '.local/bin/try-weft')
    const drafts = join(home, 'Library/Application Support/Weft/Mac')
    const support = join(home, 'Library/Application Support/page.weft.mac')
    const checksum = (s: string) => createHash('sha256').update(s).digest('hex')
    const raw = template.replace(/arm64; digest=[0-9a-f]{64}/, 'arm64; digest=' + checksum('node'))
    const release = (version: string) => raw.replace("archive=''", "archive='" + checksum(version) + "'")
    const stub = (name: string, code: string) => writeFileSync(join(bin, name), '#!/bin/sh\nset -eu\n' + code + '\n', { mode: 0o700 })
    const env = { HOME: home, SHELL: '/bin/zsh', PATH: bin + ':/usr/bin:/bin' }
    const install = (input: string) => spawnSync('/bin/sh', [], { input, encoding: 'utf8', timeout: 5000, env })
    const launch = (...args: string[]) => spawnSync(target, args, { encoding: 'utf8', timeout: 5000, env })
    const read = (path: string) => readFileSync(path, 'utf8')
    try {
        mkdirSync(bin)
        mkdirSync(join(home, '.local/bin'), { recursive: true })
        mkdirSync(drafts, { recursive: true })
        writeFileSync(join(drafts, 'draft.json'), 'unsent')
        writeFileSync(target, "#!/bin/sh\n# Weft Mac trial launcher\n    archive='" + checksum('old') + "'\n", { mode: 0o700 })
        writeFileSync(join(home, 'template'), raw)
        stub('uname', 'if [ "$1" = -s ]; then echo Darwin; else echo arm64; fi')
        stub('id', 'echo 501')
        stub('curl', [
            'while [ "$#" -ge 2 ] && [ "$1" != "-o" ]; do url=$1; shift; done',
            'echo "$url" >> "$HOME/downloads"',
            'case "$url" in',
            '  https://weft.page/mac.sh) cp "$HOME/latest" "$2";;',
            '  https://weft.page/weft-mac-*.zip) cp "$HOME/release" "$2";;',
            '  https://nodejs.org/dist/*) printf node > "$2";;',
            '  *) exit 1;;',
            'esac',
        ].join('\n'))
        stub('ditto', 'mkdir "$4/payload"; cp "$HOME/template" "$4/payload/try-weft"; cp "$3" "$4/payload/version"')
        stub('tar', 'echo unpack >> "$HOME/unpacks"; mkdir "$4/bin"; cp "$HOME/bin/runtime" "$4/bin/node"; touch "$4/LICENSE"')
        stub('codesign', 'test ! -f "$HOME/bad-signature"')
        stub('runtime', 'echo "started $(cat "$(dirname "$1")/version") ${2:-}"')
        writeFileSync(join(home, 'release'), 'v1')
        expect(install(release('v1')).stdout).toContain('started v1')
        const v1 = read(target)
        expect(v1).toContain(checksum('v1'))
        const downloaded = read(join(home, 'downloads'))
        expect(launch('--read-only').stdout).toBe('started v1 --read-only\n')
        expect(read(join(home, 'downloads'))).toBe(downloaded)
        expect(read(join(home, 'unpacks'))).toBe('unpack\n')

        // A mismatched bootstrap is data, never shell input.
        writeFileSync(join(home, 'latest'), 'touch "$HOME/ran"\n' + release('v1'))
        expect(launch('--update').stderr).toContain('do not match')
        expect(readdirSync(home)).not.toContain('ran')
        expect(read(target)).toBe(v1)
        writeFileSync(join(home, 'latest'), release('v2'))
        expect(launch('--update').status).toBe(1) // wrong ZIP
        expect(read(target)).toBe(v1)
        writeFileSync(join(home, 'release'), 'v2')
        writeFileSync(join(home, 'bad-signature'), '')
        expect(launch('--update').status).toBe(1)
        expect(read(target)).toBe(v1)
        rmSync(join(home, 'bad-signature'))
        expect(launch().stdout).toContain('started v1')
        expect(launch('--update', '--no-open').stdout).toContain('started v2 --no-open')
        expect(read(target)).toContain(checksum('v2'))
        expect(read(join(home, '.zshrc')).match(/alias try-weft=/g)).toHaveLength(1)
        // A second tool on PATH must survive while the existing Weft
        // shortcut still gets the new release at its original path.
        stub('try-weft', 'echo other')
        writeFileSync(join(home, 'release'), 'v3')
        const update = install(release('v3'))
        expect(update.stdout).toContain('~/.local/bin/try-weft')
        expect(read(target)).toContain(checksum('v3'))
        expect(read(join(bin, 'try-weft'))).toContain('echo other')
        const requests = read(join(home, 'downloads'))
        const unpacks = read(join(home, 'unpacks'))
        rmSync(join(home, 'Library/Caches'), { recursive: true, force: true })
        rmSync(join(support, checksum('node')))
        expect(launch().stdout).toContain('started v3')
        expect(read(join(home, 'downloads'))).toBe(requests)
        expect(read(join(home, 'unpacks'))).toBe(unpacks)
        expect(read(join(drafts, 'draft.json'))).toBe('unsent')
        expect(read(join(support, checksum('v1')))).toBe('v1')
        const runtime = join(support, 'node-' + checksum(read(join(bin, 'runtime'))))
        writeFileSync(runtime, '#!/bin/sh\necho damaged > "$HOME/ran"\n')
        expect(launch().status).toBe(1)
        expect(read(join(home, 'downloads'))).toBe(requests)
        expect(readdirSync(home)).not.toContain('ran')
    } finally {
        rmSync(home, { recursive: true, force: true })
    }
}, 20000)
