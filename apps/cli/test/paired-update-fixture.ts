import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pairedGenerator } from '../src/paired-service'

const cli = join(import.meta.dir, '../src/cli.ts')
const tag = 'tablet-v2.10.0'
const commit = 'a'.repeat(40)
const args = ['setup', '--update-paired', '--release', tag, '--no-auto-reinstall']
const secret = 'fixture-private-pairing'
const payload = Buffer.alloc(256)
payload.writeUInt32BE(0x7f454c46, 0)
payload[4] = 2
payload[5] = payload[6] = 1
payload.writeUInt16LE(183, 18)
payload.write('weft-dbus-profile=current weft-encrypted-profile=v1 weft-paired-profile=v2 weft-journal=v3 weft-installed-pairing=v2', 64)

function testOptions() {
    const run = (...values: string[]) => Bun.spawnSync([process.execPath, cli, ...values], {
        env: { PATH: '', RM_SSH_PASS: '' },
    })
    for (const bad of [
        ['doctor', '--update-paired'], args.slice(0, -1), ['setup', '--update-paired', '--no-auto-reinstall'],
        args.map(a => a === tag ? 'latest' : a),
        ...['--store-timeout', '--profile', '--paired-profile', '--connect', '--companion', '--token'].map(k => [...args, k, secret]),
        ...['--experimental-rm2', '--weft-only'].map(k => [...args, k]),
    ]) {
        const result = run(...bad)
        expect(result.exitCode).toBe(1)
        expect(result.stdout.toString()).toBe('')
        expect(result.stderr.toString()).not.toContain(secret)
    }
    const dry = run(...args, '--dry-run', '--password', secret)
    expect(dry.exitCode).toBe(0)
    expect(dry.stdout.toString()).not.toContain(secret)
}

function simulate(failure: string) {
    const candidate = Buffer.from(payload)
    if (failure === 'old-release') candidate.fill(0, candidate.indexOf('weft-installed-pairing=v2'))
    const sha = createHash('sha256').update(candidate).digest('hex')
    const temp = realpathSync(mkdtempSync(join(tmpdir(), 'weft-paired-update-')))
    const path = (name: string) => join(temp, name)
    const home = path('home/root/weft')
    const deployment = home + '/paired/4058808d-3333-4333-b2bc-123456789000'
    const daemon = deployment + '/rmsyncd'
    const pairing = deployment + '/profile.json'
    const receipt = deployment + '/verified-release'
    const config = home + '/cloud.json'
    const other = home + '/paired/12345678-9999-4234-8234-123456789000'
    const unit = path('run/systemd/generator.early/weft.service')
    const generator = path('usr/local/lib/systemd/system-generators/weft-paired')
    const journal = home + '/history-' + '1'.repeat(32) + '/directory'
    const old = 'installed weft-paired-profile=v2 weft-journal=v3'
    const version = failure === 'downgrade' ? 'tablet-v3.0.0' : failure === 'changed' ? tag : 'tablet-v1.2.3'
    const installed = failure === 'stale-receipt' ? '1'.repeat(64) : createHash('sha256').update(old).digest('hex')
    const previous = `${version} ${commit} ${installed}\n`
    const backed = !['success', 'health'].includes(failure)
    try {
        for (const folder of [deployment, other, journal, path('proc/111'), join(unit, '..'), join(generator, '..')]) {
            mkdirSync(folder, { recursive: true, mode: 0o700 })
        }
        const file = (name: string, content: string | Buffer, mode = 0o600) => writeFileSync(name, content, { mode })
        const tool = (name: string, commands: string) => file(path(name), '#!/bin/sh\n' + commands + '\n', 0o755)
        file(config, secret + '-config')
        file(pairing, secret + '-original')
        file(daemon, old, 0o700)
        file(other + '/rmsyncd', 'unused', 0o700)
        file(home + '/rmsyncd', 'weft-only weft-journal=v3', 0o700)
        file(home + '/verified-release', `tablet-v1.0.0 ${commit} ${'0'.repeat(64)}\n`)
        file(home + '/boot-guard.sh', 'unmodified')
        file(journal + '/journal.v3', 'signed prior history')
        if (backed) file(receipt, previous)
        const generated = pairedGenerator(generator, ':', 937, { deployment, config })
        const service = generated.split("<<'WEFT_UNIT'\n")[1]!.split('\nWEFT_UNIT')[0] + '\n'
        file(generator, generated, 0o755)
        file(unit, service)
        symlinkSync(daemon, path('proc/111/exe'))
        file(path('proc/111/cmdline'), [daemon, '--paired-profile', pairing, '--cloud-config', config, ''].join('\0'))
        file(path('signed-daemon'), candidate)
        file(path('running'), 'old')
        if (failure === 'unpaired') file(generator, pairedGenerator(generator, ':', 937))
        if (failure === 'ambiguous') file(generator, generated + service)
        if (failure === 'wrong-process') file(path('proc/111/cmdline'), 'other\0')
        if (failure === 'path') file(unit, service.replaceAll(deployment, other))
        if (failure === 'missing-config') rmSync(config)
        if (failure === 'missing-profile') rmSync(pairing)
        if (failure === 'linked-config') {
            rmSync(config)
            symlinkSync(pairing, config)
        }
        if (failure === 'linked-profile') {
            rmSync(pairing)
            symlinkSync(config, pairing)
        }
        if (failure === 'linked-daemon') {
            rmSync(daemon)
            symlinkSync(other + '/rmsyncd', daemon)
        }
        if (failure === 'linked-receipt') {
            rmSync(receipt)
            symlinkSync(home + '/verified-release', receipt)
        }
        const before = [config, pairing, daemon, receipt, unit, generator, home + '/rmsyncd', other + '/rmsyncd',
            home + '/verified-release', home + '/boot-guard.sh', journal + '/journal.v3']
            .map(name => ({ name, data: existsSync(name) ? readFileSync(name) : undefined }))

        // No executable in this private PATH can reach a real tablet or release.
        for (const name of ['awk', 'cat', 'chmod', 'cmp', 'cp', 'cut', 'grep', 'mkdir', 'mktemp', 'readlink',
            'realpath', 'rm', 'rmdir', 'sed', 'sort', 'tr']) symlinkSync(Bun.which(name)!, path(name))
        for (const name of ['sync', 'sleep']) tool(name, 'exit 0')
        tool('seq', 'echo 1')
        tool('mv', `case "$FAILURE:$2" in
    receipt-rename:*/setup-stage-*/receipt.new) exit 1 ;;
esac
exec /bin/mv "$@"`)
        tool('stat', `case "$2" in
    %u) echo 0 ;; %a) echo 700 ;; %u:%h) echo 0:1 ;; %d) echo 1 ;; %d:%i) echo 1:2 ;;
    *) exit 1 ;;
esac`)
        tool('flock', 'test "$*" = "-n 9" && test "$FAILURE" != locked')
        if (process.platform === 'darwin') tool('sha256sum', 'exec /usr/bin/shasum -a 256 "$@"')
        else symlinkSync(Bun.which('sha256sum')!, path('sha256sum'))
        file(path('release.ts'), `
import { readFileSync, writeFileSync } from 'node:fs'
globalThis.fetch = async (url, options) => {
    if (options?.credentials !== 'omit' || new Headers(options.headers).has('authorization')) throw Error('unexpected credentials')
    const mode = process.env.FAILURE
    const limited = () => new Response(null, { status: 403, headers: {
        'x-ratelimit-remaining': mode === 'forbidden' ? '1' : '0', 'x-ratelimit-reset': '1893456000',
    } })
    const metadata = data => {
        if (!mode.startsWith('quota') && mode !== 'forbidden') return Response.json(data)
        writeFileSync(process.env.TABLET + '/endpoint', url.slice('https://api.github.com'.length))
        writeFileSync(process.env.TABLET + '/metadata', JSON.stringify(data))
        return limited()
    }
    const api = 'https://api.github.com/repos/bxff/weft/'
    const guard = '7aa37e65361bb219f579ea4926f73e7fa364fc59'
    switch (url) {
        case api + 'releases/tags/${tag}': return metadata({ tag_name: '${tag}', draft: false, prerelease: false })
        case api + 'git/ref/tags/${tag}': return metadata({ object: { type: 'commit', sha: '${commit}' } })
        case api + 'compare/' + guard + '...${commit}?per_page=1': return metadata({ status: 'ahead', merge_base_commit: { sha: guard } })
        case 'https://github.com/bxff/weft/releases/download/${tag}/rmsyncd-aarch64':
            return mode === 'asset-limit' ? limited() : new Response(readFileSync(process.env.TABLET + '/signed-daemon'))
        case api + 'attestations/sha256:${sha}?per_page=100': return metadata({ attestations: [{ bundle: { test: true } }] })
        default: throw Error('unexpected external request')
    }
}
`)
        tool('gh', `if [ "$1" = api ]; then
    echo api >> "$TABLET/api"
    test "$*" = "api --hostname github.com --method GET $(cat "$TABLET/endpoint")" || exit 2
    test "$GH_HOST:$GH_PROMPT_DISABLED:$GH_TOKEN" = 'github.com:1:' || exit 2
    if [ "$FAILURE" = quota-unavailable ]; then echo '${secret}' >&2; exit 1; fi
    exec cat "$TABLET/metadata"
fi
test "$1 $2" = 'attestation verify' &&
    test "$FAILURE" != unsigned && test "$FAILURE" != quota-unsigned &&
    cmp -s "$3" "$TABLET/signed-daemon" &&
    test "$8 $9 \${10} \${11} \${12} \${13} \${14}" = '--signer-workflow bxff/weft/.github/workflows/release-tablet.yml --source-ref refs/tags/${tag} --source-digest ${commit} --deny-self-hosted-runners'`)
        tool('scp', `for arg do src=$target; target=$arg; done
target=$(printf '%s' "$target" | cut -d: -f2-)
case "$target" in /home/root/weft/setup-stage-*/rmsyncd.new) ;; *) exit 1 ;; esac
echo transferred > "$TABLET/copied"
if [ "$FAILURE" = corrupt ]; then echo changed > "$TABLET$target"; else cp "$src" "$TABLET$target"; fi`)
        tool('ssh', `case "$1" in -fNM|-O) exit 0 ;; esac
for arg do remote=$arg; done
rewrite() {
    sed -E -e 's@\\$\\(([^ ]*/rmsyncd.new) --check-@$\\(check-daemon \\1 --check-@g' \\
        -e "s|/usr/local/|$TABLET/usr/local/|g" -e "s|/run/|$TABLET/run/|g" \\
        -e "s|/proc/|$TABLET/proc/|g" -e "s|/home|$TABLET/home|g"
}
case "$remote" in
    "uname -m") echo aarch64; exit 0 ;;
    "sh -s") rewrite > "$TABLET/activate"; /bin/sh -s < "$TABLET/activate" ;;
    *) /bin/sh -c "$(printf '%s' "$remote" | rewrite)" ;;
esac`)
        tool('check-daemon', `cmp -s "$1" "$TABLET/signed-daemon" || exit 78
shift
case "$1" in
    --check-dbus-profile) echo weft-dbus-profile=current ;;
    --check-journal-format) echo weft-journal=v3 ;;
    --check-encrypted-profile) test "$2" = "${config}" || exit 78; echo weft-encrypted-profile=v1 ;;
    --check-paired-profile) echo unexpected > "$TABLET/used-enrollment"; exit 78 ;;
    --check-installed-pairing)
        test ! -f "$TABLET/running" && test "$#" = 4 &&
            test "$2" = "${pairing}" && test "$3" = --cloud-config && test "$4" = "${config}" || exit 78
        echo checked > "$TABLET/checked"
        if [ "$FAILURE" = invalid-profile ]; then cat "$2" >&2; exit 78; fi
        echo weft-installed-pairing=v2 ;;
    *) exit 78 ;;
esac`)
        tool('dbus-send', `if [ "$FAILURE" = bus-owner ] && cmp -s '${daemon}' "$TABLET/signed-daemon"; then
    echo 'uint32 222'
else
    echo 'uint32 111'
fi`)
        tool('wget', `if [ "$FAILURE" = health ] && cmp -s '${daemon}' "$TABLET/signed-daemon"; then exit 1; fi
echo '{}'`)
        tool('systemctl', `echo "$*" >> "$TABLET/commands"
case "$*" in
    'is-enabled rm-sync.service') if [ "$FAILURE" = stock-enabled ]; then echo enabled; else echo masked; fi ;;
    'is-active --quiet xochitl.service') exit 0 ;;
    'is-active --quiet weft.service') test -f "$TABLET/running" ;;
    'show --property=MainPID --value weft.service') echo 111 ;;
    'show -p ActiveState -p MainPID -p ControlPID rm-sync.service'|'show -p ActiveState -p ControlPID -p MainPID weft.service')
        printf 'ActiveState=inactive\\nControlPID=0\\nMainPID=0\\n' ;;
    'show -p FragmentPath --value weft.service') echo '${unit}' ;;
    'show -p DropInPaths --value weft.service') exit 0 ;;
    'stop weft.service') rm -f "$TABLET/running" ;;
    'start weft.service')
        if [ "$FAILURE" = startup ] && cmp -s '${daemon}' "$TABLET/signed-daemon"; then exit 1; fi
        echo active > "$TABLET/running" ;;
    *) exit 1 ;;
esac`)
        const run = Bun.spawnSync([process.execPath, '--preload', path('release.ts'), cli, ...args], {
            env: { PATH: temp, TABLET: temp, FAILURE: failure, RM_SSH_PASS: '', GH_HOST: 'example.invalid', GH_TOKEN: 'fixture' },
        })
        const output = run.stdout.toString() + run.stderr.toString()
        const success = failure === 'success' || failure === 'quota'
        const calls = existsSync(path('api')) ? readFileSync(path('api'), 'utf8') : ''
        const expected = failure === 'quota-unavailable' ? 1 : failure.startsWith('quota') ? 4 : 0
        expect(calls).toBe('api\n'.repeat(expected))
        if (failure === 'quota-unavailable') expect(output).toContain('2030-01-01T00:00:00')
        expect(output).not.toContain(secret)
        expect(run.exitCode, failure + '\n' + output).toBe(success ? 0 : 1)
        const commands = readFileSync(path('commands'), 'utf8')
        expect(commands).not.toContain('daemon-reload')
        expect(commands).not.toContain('stop rm-sync')
        expect(existsSync(path('running'))).toBe(true)
        const activated = success || ['startup', 'health', 'invalid-profile', 'receipt-rename', 'bus-owner'].includes(failure)
        expect(commands.includes('stop weft.service'), failure).toBe(activated)
        expect(existsSync(path('checked')), failure).toBe(activated)
        expect(existsSync(path('used-enrollment'))).toBe(false)
        if (!success && activated) expect(output).toContain('previous paired service was restored')
        if (['unsigned', 'quota-unsigned', 'forbidden', 'quota-unavailable', 'asset-limit'].includes(failure)) expect(existsSync(path('copied'))).toBe(false)
        for (const { name, data } of before) {
            if (success && name === daemon) expect(readFileSync(daemon)).toEqual(payload)
            else if (success && name === receipt) expect(readFileSync(receipt, 'utf8')).toBe(`${tag} ${commit} ${sha}\n`)
            else if (data) expect(readFileSync(name), failure + ' ' + name).toEqual(data)
            else expect(existsSync(name)).toBe(false)
        }
        expect(readdirSync(home).some(name => name.startsWith('setup-'))).toBe(false)
        expect(readdirSync(deployment).some(name => name.startsWith('.weft-update'))).toBe(false)
    } finally {
        rmSync(temp, { recursive: true, force: true })
    }
}

const scenarios = ['success', 'quota', 'quota-unsigned', 'quota-unavailable', 'forbidden', 'asset-limit', 'unpaired', 'ambiguous', 'wrong-process', 'path', 'missing-config',
    'missing-profile', 'linked-config', 'old-release', 'linked-profile', 'linked-daemon', 'linked-receipt',
    'unsigned', 'corrupt', 'locked', 'downgrade', 'changed', 'stock-enabled', 'stale-receipt',
    'invalid-profile', 'startup', 'health', 'receipt-rename', 'bus-owner']

export function registerPairedUpdateCases(part: number, total: number) {
    if (part === 0) test('paired update rejects incompatible options before SSH and dry-run never connects', testOptions)
    for (const scenario of scenarios.filter((_, index) => index % total === part)) {
        test('signed paired update, ' + scenario, () => simulate(scenario), 20_000)
    }
}
