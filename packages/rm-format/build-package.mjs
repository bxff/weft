// The workspace loads TypeScript directly in Bun and Vite. Stage a standalone
// ESM package for npm without changing how those applications start.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const root = fileURLToPath(new URL('./', import.meta.url))
execFileSync(process.execPath, ['build-wasm.mjs', '--check'], { cwd: root, stdio: 'inherit' })
const output = join(root, 'dist/npm')
rmSync(output, { recursive: true, force: true })
mkdirSync(output, { recursive: true })
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
execFileSync(process.execPath, [tsc, '-p', 'tsconfig.json', '--outDir', output,
    '--composite', 'false', '--sourceMap', 'false', '--declarationMap', 'false'], { cwd: root, stdio: 'inherit' })

const { version, description, license, homepage, repository } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const manifest = {
    name: '@bxff/rm-format', version, description, license, homepage, repository, type: 'module',
    types: './index.d.ts', exports: { '.': { types: './index.d.ts', import: './index.js' } },
    publishConfig: { access: 'public' },
}
writeFileSync(join(output, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
copyFileSync(join(root, 'README.md'), join(output, 'README.md'))
copyFileSync(join(root, '../../LICENSE'), join(output, 'LICENSE'))
