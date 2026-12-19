import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const fixture = join(root, '../../fixtures/ferrari-poc-append-history.rm')
const consumer = mkdtempSync(join(tmpdir(), 'weft-codec-'))
const run = (command, args) => execFileSync(command, args, { cwd: consumer, stdio: 'inherit' })

try {
    run(process.execPath, [join(root, 'build-package.mjs')])
    const packed = execFileSync('npm', ['pack', join(root, 'dist/npm'), '--offline', '--json'], { cwd: consumer })
    const [{ filename, files, name }] = Object.values(JSON.parse(packed))
    assert.equal(name, '@bxff/rm-format')
    assert.ok(files.some(file => file.path === 'LICENSE'))
    assert.ok(files.some(file => file.path === 'wasm.generated.js'))
    assert.ok(files.some(file => file.path === 'wasm.generated.d.ts' && file.size < 1024))
    writeFileSync(join(consumer, 'package.json'), '{"private":true,"type":"module"}')
    run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', './' + filename])
    const sample = `import { RmDocument, readBlocks, rootTextCharPositions, type Text } from ${JSON.stringify(name)}
// Callbacks and optional strict framing used by consumers of 0.0.4.
export function inspect(pages: Uint8Array[], texts: Text[], strictFraming?: boolean) {
    return [pages.map(RmDocument.parse), texts.map(rootTextCharPositions),
        pages.map(bytes => [...readBlocks(bytes, { strictFraming })])]
}
export function roundTrip(bytes: Uint8Array): Uint8Array {
    return RmDocument.parse(bytes).serialize()
}`
    writeFileSync(join(consumer, 'consumer.ts'), sample)
    run(process.execPath, [createRequire(import.meta.url).resolve('typescript/bin/tsc'),
        '--module', 'nodenext', '--target', 'es2022', '--strict', '--exactOptionalPropertyTypes', 'consumer.ts'])
    run(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict'
        import { readFileSync } from 'node:fs'
        import { roundTrip } from './consumer.js'
        import * as codec from '@bxff/rm-format'
        for (const helper of ['mergeRootTextInto', 'mergeLegacyRootTextInto', 'rootTextUnresolvedMergeSlots',
            'verifyOpaqueRootText', 'rootTextStateKey']) assert.equal(helper in codec, false)
        assert.equal(typeof codec.insertText, 'function')
        const page = readFileSync(process.argv[1])
        assert.ok(page.equals(roundTrip(page)))
    `, fixture])
    if (process.argv[2]) copyFileSync(join(consumer, filename), process.argv[2])
} finally {
    rmSync(consumer, { recursive: true, force: true })
}
