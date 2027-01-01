import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scenarios = ['truncated', 'profile', 'profile-update', 'profile-refused', 'profile-health', 'release-profile', 'release-old-journal', 'auto-old-journal', 'auto-wrong-journal', 'release-failed-journal', 'success', 'mask', 'stop', 'restart', 'health', 'writer-not-stopped-health', 'stock-failed-health', 'upgrade', 'xochitl', 'wrong-owner', 'delayed-owner', 'auto-success', 'auto-health', 'auto-upgrade-health', 'auto-xochitl', 'auto-no-config-health', 'auto-config-stage', 'auto-activation-busy', 'auto-flock-busy', 'auto-stale-activation', 'auto-runtime-mask-health', 'auto-missing-owner', 'release', 'release-health', 'release-downgrade', 'release-retag', 'release-replaced-binary', 'release-same', 'release-untrusted', 'release-no-attestation', 'release-reinstall', 'release-rate-limit', 'release-old-source', 'release-wrong-arch', 'release-draft', 'release-copy-corrupt', 'release-activation-busy', 'release-flock-busy', 'release-xochitl', 'release-receipt', 'auto-vs-release', 'release-vs-auto']

function runScenario(failure: string) {
    const dir = mkdtempSync(join(tmpdir(), 'weft-manual-rollback-'))
    const path = (name: string) => join(dir, name)
    try {
        for (const name of [
            'apps/cli/src', 'device/target/aarch64-unknown-linux-musl/release',
            'usr/bin', 'usr/lib/systemd/system/multi-user.target.wants',
            'usr/lib/systemd/system/xochitl.service.d', 'home/root/weft', 'run',
        ]) mkdirSync(path(name), { recursive: true })
        const cli = path('apps/cli/src/cli.ts')
        copyFileSync(join(import.meta.dir, '../src/cli.ts'), cli)
        copyFileSync(join(import.meta.dir, '../src/tablet-release.ts'), path('apps/cli/src/tablet-release.ts'))
        writeFileSync(path('device/target/aarch64-unknown-linux-musl/release/rmsyncd'), '')
        writeFileSync(path('usr/bin/rm-sync'), 'stock binary fixture')
        const config = JSON.stringify({
            directory: { library: '1'.repeat(32), key: '2'.repeat(64), from: '3'.repeat(64) },
            sync: { relay: 'https://relay.example', token: 'che_' + '4'.repeat(64), replica: '5'.repeat(32) },
        })
        const journal = path('home/root/weft/history-' + '1'.repeat(32) + '-' + '5'.repeat(32))
        writeFileSync(path('tablet.json'), failure === 'profile-refused' ? config.replace('5'.repeat(32), '6'.repeat(32)) : config)
        if (failure !== 'profile') {
            writeFileSync(path('home/root/weft/cloud.json'), config, { mode: 0o600 })
            mkdirSync(journal)
            writeFileSync(join(journal, 'entry'), 'offline')
        }
        const legacyUpgrade = failure === 'auto-upgrade-health' || failure === 'release-xochitl'
        const root = join(journal, 'directory')
        if (legacyUpgrade) {
            mkdirSync(root)
            writeFileSync(join(root, '0000000000000000.' + 'b'.repeat(64)), 'old packet')
            writeFileSync(join(root, '.pending-delivery'), 'old install')
            writeFileSync(join(root, 'unknown'), 'unrecognized')
            symlinkSync('nonexistent', join(root, 'private'))
        }
        const originalFiles = legacyUpgrade ? readdirSync(root).sort() : []
        const reconnect = failure === 'release-reinstall'
        const helper = path('home/root/.local/bin/weft-tablet')
        const helperUnit = path('usr/lib/systemd/system/weft-tablet-private-tunnel.service')
        const optional = reconnect || failure === 'auto-success'
        if (optional) {
            mkdirSync(path('home/root/.local/bin'), { recursive: true })
            writeFileSync(helper, 'separate helper')
            writeFileSync(helperUnit, 'private service')
        }
        const priorV3 = reconnect || failure === 'profile-update' || failure === 'release-health'
        if (priorV3) {
            mkdirSync(root)
            writeFileSync(join(root, 'journal.v3'), 'prior boundary')
            writeFileSync(join(root, 'saves.v3'), 'prior offline work')
            writeFileSync(join(root, 'object-' + 'f'.repeat(64)), 'original resource')
        }
        const interrupted = path('home/root/weft/history-' + '6'.repeat(32))
        if (legacyUpgrade) {
            mkdirSync(interrupted)
            writeFileSync(join(interrupted, 'saves.v3'), 'interrupted')
            symlinkSync('not-present', join(interrupted, 'journal.v3'))
            symlinkSync(interrupted, join(interrupted, 'directory'))
            symlinkSync(interrupted, path('home/root/weft/history-' + '7'.repeat(32)))
        }
        writeFileSync(path('home/root/weft/rmsyncd'), 'original daemon')
        writeFileSync(path('usr/lib/systemd/system/weft.service'), 'original unit')
        writeFileSync(path('usr/lib/systemd/system/xochitl.service.d/weft.conf'), 'original drop-in')
        symlinkSync('/previous/weft.service', path('usr/lib/systemd/system/multi-user.target.wants/weft.service'))
        const verified = failure.startsWith('release')
        const commit = 'a'.repeat(40)
        const oldJournal = failure.endsWith('-old-journal')
        const binary = Buffer.alloc(160)
        binary.writeUInt32BE(0x7f454c46, 0)
        binary[4] = failure === 'release-wrong-arch' ? 1 : 2
        binary[5] = binary[6] = 1
        binary.writeUInt16LE(183, 18)
        binary.write(' weft-dbus-profile=current weft-encrypted-profile=v1 ', 64)
        if (!oldJournal) binary.write(' weft-journal=v3 ', 128)
        const sha256 = createHash('sha256').update(binary).digest('hex')
        const installedReceipt = failure === 'release-downgrade' ? `tablet-v3.0.0 ${commit} ${sha256}\n`
            : failure === 'release-retag' ? `tablet-v2.10.0 ${'b'.repeat(40)} ${sha256}\n`
            : failure === 'release-replaced-binary' ? `tablet-v2.10.0 ${commit} ${'b'.repeat(64)}\n`
            : failure === 'release-same' ? `tablet-v2.10.0 ${commit} ${sha256}\n`
            : `tablet-v2.9.9 ${commit} ${sha256}\n`
        if (verified) writeFileSync(path('home/root/weft/verified-release'), installedReceipt)
        if (verified || failure === 'auto-vs-release') writeFileSync(path('signed-daemon'), binary)
        const auto = failure.startsWith('auto-')
        const upgrade = failure === 'upgrade' || failure === 'auto-upgrade-health'
        if (auto) {
            if (upgrade) writeFileSync(path('usr/bin/rm-sync.original'), 'older preserved stock copy')
            writeFileSync(path('home/root/weft/boot-guard.sh'), 'original boot guard')
            writeFileSync(path('home/root/weft/install-service.sh'), 'original legacy script')
            writeFileSync(path('home/root/weft/firmware-mismatch'), 'original mismatch marker')
        }
        const runtimeMask = failure === 'auto-runtime-mask-health'
        const stockFailed = failure === 'stock-failed-health'
        writeFileSync(path(runtimeMask ? 'stock-mask-runtime' : upgrade ? 'stock-mask' : stockFailed ? 'stock-failed' : 'stock-active'), '')
        const fallbackBusy = failure.endsWith('-activation-busy')
        const flockBusy = failure.endsWith('-flock-busy')
        const staleActivation = failure === 'auto-stale-activation'
        if (fallbackBusy) mkdirSync(path('run/weft-setup-activation.busy'))
        if (staleActivation) {
            mkdirSync(path('home/root/weft/setup-activation.lock'))
            writeFileSync(path('run/weft-setup-activation.lock'), '')
        }
        // Restrict the fake tablet's tools so a host flock does not hide the fallback path.
        const tools = ['sort', 'awk', 'cat', 'chmod', 'cmp', 'cp', 'cut', 'grep', 'head', 'ln', 'mkdir', 'mktemp', 'mv', 'rm', 'rmdir', 'sed', 'touch', 'tr']
        if (process.platform === 'darwin') tools.push('shasum', 'perl')
        else tools.push('sha256sum', 'stat')
        for (const tool of tools) {
            if (tool === 'mv' && failure === 'release-receipt') continue
            symlinkSync(Bun.which(tool)!, path(tool))
        }
        const mock = (name: string, script: string) =>
            writeFileSync(path(name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
        if (process.platform === 'darwin') mock('sha256sum', 'shasum -a 256 "$@"')
        if (flockBusy || staleActivation) {
            mock('flock', 'test "$*" = "-n 9" && test -f /dev/fd/9 && test "${FAILURE%-flock-busy}" = "$FAILURE"')
        }
        if (process.platform === 'darwin') mock('stat', 'exec /usr/bin/stat -f "%d:%i" "$3"')
        mock('journalctl', 'exit 0')
        mock('sleep', 'exit 0')
        mock('mount', 'printf "%s\\n" "$*" >> "$TABLET/mount.log"')
        mock('wget', `
case "$FAILURE" in
    *health) exit 1 ;;
    delayed-owner) if [ ! -f "$TABLET/retried" ]; then touch "$TABLET/retried"; exit 1; fi ;;
esac
exit 0
`)
        if (failure === 'release-receipt') mock('mv', `
case "$1" in
    "$TABLET"/home/root/weft/setup-stage-*/receipt.new)
        echo 'injected receipt write failure' >&2
        exit 1 ;;
esac
exec /bin/mv "$@"
`)
        const publicGitHub = path('public-github.ts')
        writeFileSync(publicGitHub, `
import { appendFileSync, readFileSync } from 'node:fs'
globalThis.fetch = async (url, options) => {
    if (options?.credentials !== 'omit' || new Headers(options?.headers).has('authorization')) {
        throw Error('Expected anonymous public GitHub requests')
    }
    appendFileSync(process.env.TABLET + '/public-github.log', url + '\\n')
    const api = 'https://api.github.com/repos/bxff/weft/'
    switch (url) {
        case api + 'releases/tags/tablet-v2.10.0':
            return Response.json({ tag_name: 'tablet-v2.10.0', draft: process.env.FAILURE === 'release-draft', prerelease: false })
        case api + 'git/ref/tags/tablet-v2.10.0':
            return Response.json({ object: { type: 'tag', sha: '${'b'.repeat(40)}' } })
        case api + 'git/tags/${'b'.repeat(40)}':
            return Response.json({ object: { type: 'commit', sha: '${commit}' } })
        case api + 'compare/7aa37e65361bb219f579ea4926f73e7fa364fc59...${commit}?per_page=1':
            return Response.json({ status: process.env.FAILURE === 'release-old-source' ? 'behind' : 'ahead',
                merge_base_commit: { sha: '7aa37e65361bb219f579ea4926f73e7fa364fc59' } })
        case 'https://github.com/bxff/weft/releases/download/tablet-v2.10.0/rmsyncd-aarch64':
            return new Response(readFileSync(process.env.TABLET + '/signed-daemon'))
        case api + 'attestations/sha256:${sha256}?per_page=100':
            if (process.env.FAILURE === 'release-rate-limit') return new Response(null, { status: 429 })
            return Response.json({ attestations: process.env.FAILURE === 'release-no-attestation'
                ? [] : [{ bundle: { fakeBundle: 'test-only' } }] })
        default: throw Error('Unexpected public GitHub URL ' + url)
    }
}
`)
        mock('gh', `
printf '%s\\n' "$*" >> "$TABLET/gh.log"
[ "$1 $2" = "attestation verify" ] && [ "$FAILURE" != release-untrusted ] &&
[ -z "${'\$'}{GH_TOKEN-}${'\$'}{GITHUB_TOKEN-}${'\$'}{GH_ENTERPRISE_TOKEN-}${'\$'}{GITHUB_ENTERPRISE_TOKEN-}" ] &&
[ "$4 $5 $6 $7 $8 $9 ${'\$'}{10} ${'\$'}{11} ${'\$'}{12} ${'\$'}{13} ${'\$'}{14} ${'\$'}{15}" = "--hostname github.com --repo bxff/weft --signer-workflow bxff/weft/.github/workflows/release-tablet.yml --source-ref refs/tags/tablet-v2.10.0 --source-digest ${commit} --deny-self-hosted-runners --bundle" ] &&
[ "$(cat "${'\$'}{16}")" = '{"fakeBundle":"test-only"}' ] &&
cmp "$3" "$TABLET/signed-daemon"
`)
        mock('dbus-send', `
printf 'probe\\n' >> "$TABLET/dbus.log"
case "$FAILURE" in
    wrong-owner) echo '  uint32 222'; exit 0 ;;
    auto-missing-owner) exit 1 ;;
    delayed-owner) [ "$(cat "$TABLET/dbus.log")" != probe ] || exit 1 ;;
esac
echo '  uint32 111'
`)
        mock('weft-test-profile', `
if [ "$1" = --check-journal-format ]; then
    touch "$TABLET/journal-probe"
    ${oldJournal ? 'exit 2' : `
    if [ "$FAILURE" = auto-wrong-journal ]; then echo weft-journal=v2; exit 0; fi
    echo weft-journal=v3
    if [ "$FAILURE" = release-failed-journal ]; then exit 78; fi
    exit 0`}
fi
if [ "$1" = --check-encrypted-profile ]; then
    if [ -n "$WEFT_RMSYNCD" ]; then exec "$WEFT_RMSYNCD" "$@"; fi
    if [ "$#" = 4 ]; then cmp "$2" "$4" >/dev/null || exit 78; fi
    echo weft-encrypted-profile=v1
    exit 0
fi
test "$1" = --check-dbus-profile || exit 2
printf "%s\\n" "$*" >> "$TABLET/probe.log"
if [ -e "$TABLET/incompatible" ]; then
    echo 'FIRMWARE MISMATCH: unrecognized stock sync D-Bus interface' >&2
    exit 78
fi
echo weft-dbus-profile=current
`)
        mock('scp', `
for arg do src=$target; target=$arg; done
target=$(printf '%s' "$target" | cut -d: -f2-)
printf '%s\\n' "$target" >> "$TABLET/scp.log"
case "$FAILURE" in
    release-copy-corrupt) printf incorrect > "$TABLET$target" ;;
    release*|contest-release) cp "$src" "$TABLET$target" ;;
    *) cp "$TABLET/weft-test-profile" "$TABLET$target" ;;
esac
`)
        mock('ssh', `
case "$1" in -fNM|-O) exit 0 ;; esac
for arg do remote=$arg; done
rewrite() {
    sed -e 's|format=$(.* --check-journal-format)|format=$(weft-test-profile --check-journal-format)|' -e 's|result=$(.* --check-encrypted-profile|result=$(weft-test-profile --check-encrypted-profile|' -e 's|profile=$(.* --check-dbus-profile)|profile=$(weft-test-profile --check-dbus-profile)|' -e "s|/usr/|$TABLET/usr/|g" -e "s|/etc/|$TABLET/etc/|g" -e "s|/home/root/|$TABLET/home/root/|g" -e "s|/run/weft-setup-activation|$TABLET/run/weft-setup-activation|g"
}
case "$remote" in
    "uname -m"*) echo aarch64; exit 0 ;;
    "sh -s")
        if [ "$FAILURE" = truncated ]; then
            sed '/^mv .*cloud.json.new /,$d' | rewrite | /bin/sh -s
        else
            rewrite | /bin/sh -s
        fi
        exit $? ;;
    *cloud.json.new*) if [ "$FAILURE" = auto-config-stage ]; then exit 1; fi ;;

esac
/bin/sh -c "$(printf '%s' "$remote" | rewrite)"
`)
        mock('systemctl', `
printf '%s\\n' "$*" >> "$TABLET/systemctl.log"
case "$*" in
    "show --property=MainPID --value weft.service"|"show --property=MainPID --value rm-sync.service") echo 111 ;;
    "stop weft.service") rm -f "$TABLET/running" ;;
    "show -p ActiveState -p ControlPID -p MainPID weft.service")
        if [ -f "$TABLET/running" ]; then
            printf 'ActiveState=active\\nMainPID=111\\nControlPID=0\\n'
            exit 0
        fi
        if [ "$FAILURE" = writer-not-stopped-health ]; then
            printf 'ActiveState=inactive\\nMainPID=111\\nControlPID=0\\n'
            exit 0
        fi
        printf 'ActiveState=inactive\\nMainPID=0\\nControlPID=0\\n' ;;
    "is-enabled rm-sync.service"|"is-enabled rm-sync")
        if [ -f "$TABLET/stock-mask" ]; then echo masked; exit 1; fi
        if [ -f "$TABLET/stock-mask-runtime" ]; then echo masked-runtime; exit 1; fi
        if { [ "$FAILURE" = upgrade ] || [ "$FAILURE" = auto-upgrade-health ]; }; then echo masked; exit 1; fi
        echo enabled ;;
    "is-active rm-sync.service")
        if [ -f "$TABLET/stock-failed" ]; then echo failed; exit 3; fi
        if [ -f "$TABLET/stock-mask-runtime" ]; then echo inactive; exit 3; fi
        if { [ "$FAILURE" = upgrade ] || [ "$FAILURE" = auto-upgrade-health ]; }; then echo inactive; exit 3; fi
        echo active ;;
    "is-active xochitl.service") echo active ;;
    "is-active weft.service")
        if { [ "$FAILURE" = upgrade ] || [ "$FAILURE" = auto-upgrade-health ]; }; then echo active; else echo inactive; exit 3; fi ;;
    "mask rm-sync.service"|"mask rm-sync")
        touch "$TABLET/stock-mask"
        test "$FAILURE" != mask ;;
    "unmask rm-sync.service") rm -f "$TABLET/stock-mask" ;;
    "unmask --runtime rm-sync.service") rm -f "$TABLET/stock-mask-runtime" ;;
    "stop rm-sync.service"|"stop rm-sync")
        rm -f "$TABLET/stock-active"
        test "$FAILURE" != stop ;;
    "reset-failed rm-sync.service") rm -f "$TABLET/stock-failed" ;;
    "start rm-sync.service"|"start --no-block rm-sync.service") touch "$TABLET/stock-active" ;;
    "restart weft.service")
        if [ ! -e "$TABLET/incompatible" ]; then
            if [ "$FAILURE" != auto-stale-activation ]; then test -d "$TABLET/run/weft-setup-activation.busy" || exit 1; fi
            case "$FAILURE" in
              profile|profile-first-health|auto-upgrade-health|release-xochitl|writer-not-stopped-health)
                current="$TABLET/home/root/weft/history-${'1'.repeat(32)}-${'5'.repeat(32)}/directory"
                mkdir -p "$current"
                printf converted > "$current/journal.v3"
                printf encrypted > "$current/saves.v3"
                printf data > "$current/object-${'a'.repeat(64)}" ;;
              auto-vs-release)
                if FAILURE=contest-release "$CLI_BUN" --preload "$TABLET/public-github.ts" "$CLI_ENTRY" setup --no-auto-reinstall --release tablet-v2.10.0 --profile "$TABLET/tablet.json" > "$TABLET/contender.log" 2>&1; then exit 1; fi
                grep -q 'Could not lock setup activation' "$TABLET/contender.log" || exit 1 ;;
              release-vs-auto)
                if FAILURE=contest-auto "$CLI_BUN" --preload "$TABLET/public-github.ts" "$CLI_ENTRY" setup --profile "$TABLET/tablet.json" > "$TABLET/contender.log" 2>&1; then exit 1; fi
                grep -q 'Could not lock setup activation' "$TABLET/contender.log" || exit 1 ;;
            esac
        fi
        { test -f "$TABLET/stock-mask" || test -f "$TABLET/stock-mask-runtime"; } &&
            test ! -f "$TABLET/stock-active" && test ! -f "$TABLET/stock-failed" || exit 1
        test "$FAILURE" != restart && test "$FAILURE" != upgrade || exit 1
        guard() {
            sed -e 's|profile=$(.* --check-dbus-profile)|profile=$(weft-test-profile --check-dbus-profile)|' -e "s|/usr/|$TABLET/usr/|g" -e "s|/etc/|$TABLET/etc/|g" -e "s|/home/root/|$TABLET/home/root/|g" "$TABLET/home/root/weft/boot-guard.sh" | /bin/sh -s -- "$@"
        }
        guard || exit 1
        case "$FAILURE" in
            auto*) guard --repair ;;
        esac ;;
    "restart xochitl") case "$FAILURE" in *xochitl) exit 1 ;; esac ;;
esac
`)
        // The verified path can run from the packed npm entry. Legacy setup
        // uses the local daemon fixture laid out relative to the source entry.
        const packedCli = process.env.PACKED_CLI ?? cli
        const install = (scenario: string, retained = false) => Bun.spawnSync([
            process.execPath, '--preload', publicGitHub, verified ? packedCli : cli, 'setup',
            ...(auto ? [] : ['--no-auto-reinstall']),
            ...(verified ? ['--release', 'tablet-v2.10.0'] : []),
            ...(retained || failure === 'auto-no-config-health' || failure === 'profile-update' ? []
                : ['--profile', path('tablet.json')]),
        ], {
            env: { ...process.env, PATH: dir, TABLET: dir, FAILURE: scenario, GH_CONFIG_DIR: path('empty-gh-config'), GH_TOKEN: 'unused-test-token', RM_SSH_PASS: '', CLI_BUN: process.execPath, CLI_ENTRY: failure === 'auto-vs-release' ? packedCli : cli },
        })
        if (failure === 'profile') {
            for (let i = 0; i < 2; i++) {
                expect(install('profile-first-health').exitCode).toBe(1)
                expect(existsSync(path('home/root/weft/cloud.json'))).toBe(false)
                expect(existsSync(journal)).toBe(false)
            }
        }
        if (legacyUpgrade) {
            expect(install(failure).exitCode).toBe(1)
            expect(readdirSync(root).sort()).toEqual(originalFiles)
        }
        const run = (() => {
            if (!reconnect) return install(failure)
            const live = path('home/root/.local/share/remarkable/xochitl')
            mkdirSync(join(live, 'design'), { recursive: true })
            writeFileSync(join(live, 'design.metadata'), 'stock metadata')
            writeFileSync(join(live, 'design/page.rm'), 'pending pen')
            const retention = () => {
                expect(readFileSync(join(live, 'design/page.rm'), 'utf8')).toBe('pending pen')
                expect(readFileSync(join(live, 'design.metadata'), 'utf8')).toBe('stock metadata')
                expect(readFileSync(path('home/root/weft/cloud.json'), 'utf8')).toBe(config)
                expect(readFileSync(path('home/root/weft/verified-release'), 'utf8')).toBe(`tablet-v2.10.0 ${commit} ${sha256}\n`)
                expect(readFileSync(join(root, 'journal.v3'), 'utf8')).toBe('prior boundary')
                expect(readFileSync(join(root, 'saves.v3'), 'utf8')).toBe('prior offline work')
                expect(readFileSync(join(root, 'object-' + 'f'.repeat(64)), 'utf8')).toBe('original resource')
                expect(readFileSync(helper, 'utf8')).toBe('separate helper')
                expect(readFileSync(helperUnit, 'utf8')).toBe('private service')
            }
            const first = install(failure)
            expect(first.exitCode, first.stderr.toString()).toBe(0)
            retention()
            writeFileSync(path('running'), '')
            const tablet = (...args: string[]) => Bun.spawnSync([process.execPath, packedCli, ...args], {
                env: { ...process.env, PATH: dir, TABLET: dir, FAILURE: failure, RM_SSH_PASS: '' },
            })
            const remove = tablet('uninstall')
            expect(remove.exitCode, remove.stderr.toString()).toBe(0)
            expect(remove.stdout.toString()).toContain('unsent changes')
            expect(existsSync(path('stock-active'))).toBe(true)
            expect(existsSync(path('running'))).toBe(false)
            expect(existsSync(path('usr/lib/systemd/system/weft.service'))).toBe(false)
            const staged = Bun.spawnSync([path('home/root/weft/boot-guard.sh'), '--repair'], { env: { PATH: dir } })
            expect(staged.exitCode).toBe(1)
            const refusal = tablet('setup', '--connect', 'https://fixture.invalid')
            expect(refusal.exitCode).toBe(1)
            expect(refusal.stderr.toString()).toContain('without --connect')
            expect(existsSync(path('stock-active'))).toBe(true)
            retention()
            const reinstalled = install(failure, true)
            retention()
            return reinstalled
        })()
        expect(existsSync(helper)).toBe(optional)
        expect(existsSync(helperUnit)).toBe(optional)
        if (optional) {
            expect(readFileSync(helper, 'utf8')).toBe('separate helper')
            expect(readFileSync(helperUnit, 'utf8')).toBe('private service')
        }
        if (priorV3) {
            expect(readFileSync(join(root, 'journal.v3'), 'utf8')).toBe('prior boundary')
            expect(readFileSync(join(root, 'saves.v3'), 'utf8')).toBe('prior offline work')
            expect(readFileSync(join(root, 'object-' + 'f'.repeat(64)), 'utf8')).toBe('original resource')
        }
        if (legacyUpgrade) {
            expect(readFileSync(join(interrupted, 'saves.v3'), 'utf8')).toBe('interrupted')
            expect(readlinkSync(join(interrupted, 'journal.v3'))).toBe('not-present')
            expect(readlinkSync(join(interrupted, 'directory'))).toBe(interrupted)
            expect(readlinkSync(path('home/root/weft/history-' + '7'.repeat(32)))).toBe(interrupted)
            expect(readdirSync(root).sort()).toEqual(originalFiles)
            expect(readlinkSync(join(root, 'private'))).toBe('nonexistent')
            expect(readFileSync(join(root, '.pending-delivery'), 'utf8')).toBe('old install')
            expect(readFileSync(join(root, '0000000000000000.' + 'b'.repeat(64)), 'utf8')).toBe('old packet')
            const archived = readdirSync(path('home/root/weft')).filter(name => name.startsWith('setup-history.'))
            expect(archived).toHaveLength(2)
            for (const dir of archived) {
                const saved = path('home/root/weft/' + dir + '/saved/' + '1'.repeat(32) + '-' + '5'.repeat(32) + '-directory')
                expect(readFileSync(join(saved, 'saves.v3'), 'utf8')).toBe('encrypted')
                expect(readFileSync(join(saved, 'journal.v3'), 'utf8')).toBe('converted')
                expect(readFileSync(join(saved, 'object-' + 'a'.repeat(64)), 'utf8')).toBe('data')
            }
        }
        const calls = existsSync(path('systemctl.log')) ? readFileSync(path('systemctl.log'), 'utf8') : ''
        expect(calls).not.toContain('weft-tablet')
        expect(run.stdout.toString() + run.stderr.toString()).not.toMatch(/che_|22222222/)
        if (failure === 'profile') expect(existsSync(join(journal, 'directory'))).toBe(true)
        else expect(readFileSync(join(journal, 'entry'), 'utf8')).toBe('offline')
        if (failure === 'writer-not-stopped-health') {
            expect(run.exitCode).toBe(1)
            expect(run.stderr.toString()).toContain('Could not safely restore')
            expect(readFileSync(join(root, 'journal.v3'), 'utf8')).toBe('converted')
            expect(calls).not.toContain('start rm-sync.service')
            expect(calls).not.toContain('unmask rm-sync.service')
            expect(existsSync(path('stock-mask'))).toBe(true)
            return
        }
        if (failure.endsWith('-journal')) {
            expect(calls).toBe('')
            expect(existsSync(path('mount.log'))).toBe(false)
            expect(existsSync(path('journal-probe'))).toBe(!oldJournal)
            expect(run.stderr.toString()).toContain('current journal format')
        }
        if (failure === 'profile-refused') expect(calls).toBe('')
        if (reconnect || ['profile', 'profile-update', 'release-profile'].includes(failure) || failure === 'success' || failure === 'auto-success' || failure === 'delayed-owner' || failure === 'release' || failure === 'release-same' || failure.includes('-vs-') || staleActivation) {
            expect(run.exitCode, run.stderr.toString()).toBe(0)
            expect(existsSync(path('stock-mask'))).toBe(true)
            expect(existsSync(path('stock-active'))).toBe(false)
            expect(calls).toContain('restart xochitl')
            const unit = readFileSync(path('usr/lib/systemd/system/weft.service'), 'utf8')
            expect(unit).toContain('CPUWeight=25\nIOWeight=25')
            expect(unit).toContain(`ExecCondition=${path('home/root/weft/boot-guard.sh')}`)
            expect(unit.includes(`ExecStartPre=${path('home/root/weft/boot-guard.sh')} --repair`)).toBe(auto)
            expect(readFileSync(path('home/root/weft/boot-guard.sh'), 'utf8')).toContain('weft-guard')
            expect(existsSync(path('usr/bin/rm-sync.original'))).toBe(auto)
            if (verified) {
                expect(readFileSync(path('home/root/weft/rmsyncd'))).toEqual(readFileSync(path('signed-daemon')))
                expect(readFileSync(path('home/root/weft/verified-release'), 'utf8')).toBe(`tablet-v2.10.0 ${commit} ${sha256}\n`)
            } else expect(readFileSync(path('home/root/weft/rmsyncd'), 'utf8')).toContain('weft-dbus-profile=current')
            const installed = readFileSync(path('home/root/weft/cloud.json'), 'utf8')
            expect(installed).toBe(config)
            const mountCalls = readFileSync(path('mount.log'), 'utf8')
            writeFileSync(path('incompatible'), '')
            const restart = Bun.spawnSync([path('systemctl'), 'restart', 'weft.service'], {
                env: { ...process.env, PATH: dir, TABLET: dir, FAILURE: failure },
            })
            expect(restart.exitCode).toBe(1)
            expect(existsSync(path('stock-mask'))).toBe(true)
            expect(existsSync(path('stock-active'))).toBe(false)
            expect(readFileSync(path('mount.log'), 'utf8')).toBe(mountCalls)
            expect(readFileSync(path('home/root/weft/firmware-mismatch'), 'utf8')).toContain('unrecognized stock sync D-Bus interface')
        } else {
            expect(run.exitCode).toBe(1)
            if (verified) expect(readFileSync(path('home/root/weft/verified-release'), 'utf8')).toBe(installedReceipt)
            if (['release-copy-corrupt', 'release-replaced-binary'].includes(failure)) {
                expect(existsSync(path('probe.log'))).toBe(false)
                expect(calls).toBe('')
                if (failure === 'release-replaced-binary') expect(run.stderr.toString()).toContain('Verified release is older, replaced')
            }
            if (['release-untrusted', 'release-no-attestation', 'release-rate-limit', 'release-old-source', 'release-wrong-arch', 'release-draft'].includes(failure)) expect(existsSync(path('scp.log'))).toBe(false)
            expect(existsSync(path('stock-mask'))).toBe(upgrade)
            expect(existsSync(path('stock-active'))).toBe(!upgrade && !runtimeMask && !stockFailed)
            expect(existsSync(path('stock-mask-runtime'))).toBe(runtimeMask)
            if (stockFailed) {
                expect(calls).toContain('stop rm-sync.service\nreset-failed rm-sync.service\n')
                expect(calls).toMatch(/reset-failed rm-sync\.service\n[\s\S]*restart weft\.service\n/)
                expect(calls).not.toContain('start rm-sync.service')
            }
            if (upgrade) {
                expect(calls).toContain('start weft.service\n')
                expect(calls).not.toContain('unmask rm-sync.service')
            }
            if (failure === 'release-receipt') {
                expect(run.stderr.toString()).toContain('injected receipt write failure')
                expect(calls).toContain('restart xochitl\nstop weft.service')
                expect(calls).toContain('start xochitl.service')
            } else if (failure.endsWith('xochitl')) expect(calls).toContain('start xochitl.service')
            else expect(calls).not.toContain('restart xochitl')
            if (auto) {
                expect(readFileSync(path('home/root/weft/boot-guard.sh'), 'utf8')).toBe('original boot guard')
                expect(readFileSync(path('home/root/weft/firmware-mismatch'), 'utf8')).toBe('original mismatch marker')
                expect(readFileSync(path('home/root/weft/install-service.sh'), 'utf8')).toBe('original legacy script')
                if (upgrade) expect(readFileSync(path('usr/bin/rm-sync.original'), 'utf8')).toBe('older preserved stock copy')
                else expect(existsSync(path('usr/bin/rm-sync.original'))).toBe(false)
            }
            expect(readFileSync(path('home/root/weft/cloud.json'), 'utf8')).toBe(config)
            expect(readFileSync(path('home/root/weft/rmsyncd'), 'utf8')).toBe('original daemon')
            expect(readFileSync(path('usr/lib/systemd/system/weft.service'), 'utf8')).toBe('original unit')
            expect(readFileSync(path('usr/lib/systemd/system/xochitl.service.d/weft.conf'), 'utf8')).toBe('original drop-in')
            expect(readlinkSync(path('usr/lib/systemd/system/multi-user.target.wants/weft.service'))).toBe('/previous/weft.service')
        }
        expect(readdirSync(path('home/root/weft')).filter(name => name.startsWith('setup-stage-'))).toEqual([])
        expect(existsSync(path('home/root/weft/setup-activation.lock'))).toBe(staleActivation)
        expect(existsSync(path('run/weft-setup-activation.busy'))).toBe(fallbackBusy)
        if (failure === 'auto-config-stage' || fallbackBusy || flockBusy) expect(calls).toBe('')
        if (fallbackBusy) expect(run.stderr.toString()).toContain('restart the tablet if setup was interrupted')
        if (flockBusy) expect(run.stderr.toString()).toContain('another setup may be in progress')
        expect(existsSync(path('public-github.log'))).toBe(verified || failure === 'auto-vs-release')
        const failedBeforeVerifier = ['release-old-source', 'release-wrong-arch', 'release-draft', 'release-no-attestation', 'release-rate-limit'].includes(failure)
        expect(existsSync(path('gh.log'))).toBe((verified && !failedBeforeVerifier) || failure === 'auto-vs-release')
        if (failure === 'release-no-attestation') expect(run.stderr.toString()).toContain('no public attestations')
        if (failure === 'release-rate-limit') expect(run.stderr.toString()).toContain('retry later')
        if (failure.includes('-vs-')) {
            expect(readFileSync(path('contender.log'), 'utf8')).toContain('Could not lock setup activation')
            const staged = readFileSync(path('scp.log'), 'utf8').trim().split('\n')
            expect(new Set(staged).size).toBe(2)
        }
        if (failure === 'delayed-owner') expect(readFileSync(path('dbus.log'), 'utf8')).toBe('probe\nprobe\n')
        if (failure === 'wrong-owner' || failure === 'auto-missing-owner') {
            expect(run.stderr.toString()).toContain('Weft did not claim the sync bus name')
            expect(readFileSync(path('dbus.log'), 'utf8')).toBe('probe\n'.repeat(5))
        }
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

export function registerManualRollbackCases(part: number, total: number) {
    test.each(scenarios.filter((_, index) => index % total === part))(
        'setup activates or restores the previous tablet state on failure (%s)', runScenario, 15_000,
    )
}
