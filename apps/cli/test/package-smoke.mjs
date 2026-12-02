// Exercise the npm artifact, not the workspace CLI. Install from that tarball
// in an isolated directory so a missing runtime file can't resolve in the repo.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../', import.meta.url))
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'weft-package-smoke-')))
const run = (command, args, cwd) => execFileSync(command, args, {
    cwd, encoding: 'utf8', timeout: 30_000,
})

try {
    run('npm', ['pack', '--offline', '--pack-destination', scratch], source)
    const archives = readdirSync(scratch).filter(name => name.endsWith('.tgz'))
    assert.equal(archives.length, 1, 'npm pack should produce one CLI tarball')

    const consumer = join(scratch, 'consumer')
    mkdirSync(consumer)
    run('npm', [
        'install', '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock',
        join(scratch, archives[0]),
    ], consumer)
    const bin = join(consumer, 'node_modules/.bin/weft')
    const help = run(bin, ['--help'], consumer)
    assert.match(help, /usage: weft <setup\b/)
    assert.doesNotMatch(help, /Tablet installer/)
    assert.equal(run('npx', ['--offline', '--no-install', '@bxff/weft', '--help'], consumer), help)
    assert.equal(run(bin, [], consumer), help, 'no-argument pipe mode must stay noninteractive')
    for (const subcommand of ['doctor', 'uninstall', 'link', 'restore-notebook', 'restore-duplicate', 'backup', 'verify-native-capture']) {
        assert.ok(help.includes(subcommand))
    }
    assert.throws(
        () => run(join(consumer, 'node_modules/.bin/weft'), ['backup'], consumer),
        error => error.status === 1 && /^Usage: weft backup --output NEW_FOLDER/m.test(error.stderr),
        'packed backup should load its implementation and ZIP dependency',
    )
    const dryRelink = run(join(consumer, 'node_modules/.bin/weft'), [
        'link', '--cloud', 'https://relay.example', '--token', 'test-token', '--dry-run',
    ], consumer)
    assert.match(dryRelink, /Dry run: would update the link/)
    assert.ok(!dryRelink.includes('test-token'))

    const captureId = '11111111-1111-4111-a111-111111111111'
    const doc = '22222222-2222-4222-a222-222222222222'
    const page = '33333333-3333-4333-a333-333333333333'
    const archive = join(scratch, `capture-${captureId}`)
    mkdirSync(archive)
    const native = 'reMarkable .lines file, version=6          '
    const sha256 = value => createHash('sha256').update(value).digest('hex')
    const branch = name => {
        const file = name + '.rm'
        writeFileSync(join(archive, file), native)
        return { page: { file, sha256: sha256(native) }, assets: [] }
    }
    const manifest = JSON.stringify({ version: 1, captureId, doc, page, local: branch('local'), incoming: branch('incoming') })
    writeFileSync(join(archive, 'capture.json'), manifest)
    const verified = JSON.parse(run(bin, ['verify-native-capture', archive], consumer))
    assert.deepEqual(JSON.parse(run(bin, ['verify-native-capture', archive,
        '--expect-manifest-sha256', sha256(manifest)], consumer)), verified)
    assert.throws(() => run(bin, ['verify-native-capture', archive,
        '--expect-manifest-sha256', '0'.repeat(64)], consumer),
    error => error.status === 1 && !error.stdout && /does not match the staged capture receipt/.test(error.stderr))
    assert.deepEqual(verified, {
        captureId, doc, page, manifestSha256: sha256(manifest),
        local: { pageSha256: sha256(native), images: [] }, incoming: { pageSha256: sha256(native), images: [] },
    })
    const slowStdout = 'data:text/javascript,' + encodeURIComponent(`
        const write = process.stdout.write.bind(process.stdout)
        process.stdout.write = (...args) => {
            setTimeout(() => write(...args), 30)
            return false
        }
    `)
    const delayedReport = run('node', ['--import', slowStdout, bin, 'verify-native-capture', archive], consumer)
    assert.deepEqual(JSON.parse(delayedReport), verified, 'the CLI must finish writing before exiting')
    writeFileSync(join(archive, 'incoming.rm'), 'changed')
    assert.throws(() => run(bin, ['verify-native-capture', archive], consumer),
        error => error.status === 1 && !error.stdout && /Archive hash mismatch: incoming.rm/.test(error.stderr))
    console.log(`CLI smoke passed: ${archives[0]}`)
} finally {
    rmSync(scratch, { recursive: true, force: true })
}
