// Exercise the npm artifact, not the workspace CLI. Install from that tarball
// in an isolated directory so a missing runtime file can't resolve in the repo.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
    const readme = readFileSync(join(consumer, 'node_modules/@bxff/weft/README.md'), 'utf8')
    assert.match(readme, /weft tool get_brushes/)
    const brushes = JSON.parse(run(bin, ['tool', 'get_brushes'], consumer))
    assert.ok(brushes.brushes.some(item => item.brush === 'fineliner'))
    const help = run(bin, ['--help'], consumer)
    assert.match(help, /usage: weft <setup\b/)
    for (const subcommand of ['doctor', 'uninstall', 'backup', 'restore', 'verify-native-capture']) {
        assert.ok(help.includes(subcommand))
    }
    assert.doesNotMatch(help, /restore-notebook|restore-duplicate/)
    assert.match(help, /weft setup --help/)
    const setupHelp = run(bin, ['setup', '--help'], consumer)
    assert.match(setupHelp, /weft setup --release TAG --no-auto-reinstall/)
    assert.match(setupHelp, /weft setup --companion PATH/)
    assert.match(setupHelp, /weft setup --paired-profile FILE --release TAG/)
    assert.match(run(bin, ['mcp', '--help'], consumer), /Read-only by default/)
    const tools = JSON.parse(run(bin, ['tool', '--write'], consumer))
    assert.ok(tools.some(t => t.name === 'apply_ops' && t.inputSchema.properties.ops))
    execFileSync('bun', ['--no-env-file', 'test', 'test/mcp.test.ts'], {
        cwd: source, env: { ...process.env, WEFT_TEST_CLI: realpathSync(bin) }, timeout: 120_000,
    })
    const packed = readFileSync(join(consumer, 'node_modules/@bxff/weft/dist/cli.js'), 'utf8')
    assert.doesNotMatch(packed, /WEFT_RESTORE_API_KEY|api\/recovery\/(notebook|duplicate)/)
    assert.throws(
        () => run(join(consumer, 'node_modules/.bin/weft'), ['backup'], consumer),
        error => error.status === 1 && /^Usage: weft backup --output NEW_FOLDER/m.test(error.stderr),
        'packed backup should load its implementation and ZIP dependency',
    )
    assert.match(run(bin, ['restore', '--help'], consumer), /weft restore --input BACKUP_FOLDER/)
    const token = 'che_' + 'a'.repeat(64)
    const secret = 'b'.repeat(64)
    writeFileSync(join(consumer, 'tablet.json'), JSON.stringify({
        directory: { library: 'c'.repeat(32), key: secret, from: 'd'.repeat(64) },
        sync: { relay: 'https://relay.example', token, replica: 'e'.repeat(32) },
    }))
    const setup = run(bin, ['setup', '--profile', 'tablet.json', '--dry-run'], consumer)
    assert.match(setup, /stage cloud config/)
    assert.ok(!setup.includes(secret) && !setup.includes(token))

    assert.throws(() => run(bin, ['link', '--cloud', 'https://relay.example', '--token', 'test-token'], consumer),
        error => error.status === 1 && /setup --profile/.test(error.stderr) && !error.stderr.includes('test-token'))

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
    writeFileSync(join(archive, 'incoming.rm'), 'changed')
    assert.throws(() => run(bin, ['verify-native-capture', archive], consumer),
        error => error.status === 1 && !error.stdout && /Archive hash mismatch: incoming.rm/.test(error.stderr))
    if (process.argv[2]) copyFileSync(join(scratch, archives[0]), process.argv[2])
    console.log(`CLI smoke passed: ${archives[0]}`)
} finally {
    rmSync(scratch, { recursive: true, force: true })
}
