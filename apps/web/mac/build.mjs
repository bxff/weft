// The local library entry. Never package the hosted app, environment
// files, a locally installed font profile or the rest of static/.
import { cp, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = fileURLToPath(new URL('.', import.meta.url))
// Only the package builder passes a fresh payload directory. Never clear
// an arbitrary directory from the process environment.
const payload = process.argv[2]
if (payload && !payload.endsWith('/payload')) throw Error('Expected a staging directory')
const outDir = join(payload || join(root, '../../cli/dist'), 'mac')
const editor = process.env.WEFT_MAC_EDITOR_ORIGIN || 'https://weft.page'
if (editor !== 'https://weft.page' && !/^http:\/\/(localhost|127\.0\.0\.1):[1-9]\d{0,4}$/.test(editor)) {
    throw Error('Use the Weft website or a local preview for the Mac editor.')
}
await build({
    configFile: false, root, publicDir: false, envFile: false,
    define: { 'import.meta.env.WEFT_MAC_EDITOR_ORIGIN': JSON.stringify(editor) },
    build: {
        outDir, emptyOutDir: !payload, target: 'es2022', reportCompressedSize: false,
        rollupOptions: { output: {
            assetFileNames: asset => asset.names.includes('weft_revisions_bg.wasm')
                ? 'weft_revisions_bg.wasm' : 'assets/[name]-[hash][extname]',
        } },
    },
    esbuild: { jsx: 'automatic', tsconfigRaw: JSON.stringify({ compilerOptions: { jsx: 'react-jsx', verbatimModuleSyntax: true } }) },
    resolve: { alias: { $lib: join(root, '../src/lib') } },
    worker: { format: 'es' },
    plugins: [{
        name: 'weft-mac-site-boundary',
        generateBundle(_, bundle) {
            for (const file of Object.values(bundle)) {
                if (file.type !== 'chunk') continue
                if (Object.keys(file.modules).some(id => id.includes('native-font-profile.generated') ||
                    id.includes('/node_modules/tldraw/') || id.includes('/node_modules/@tldraw/editor/'))) {
                    throw Error('The Mac library must load the editor from the website.')
                }
            }
        },
    }],
})
// The CLI already ships these exact bytes for its native page checks.
// Both the browser and Node must use the same revision engine.
const wasm = 'weft_revisions_bg.wasm'
const bundle = join(outDir, wasm)
if (!(await readFile(bundle)).equals(await readFile(join(outDir, '..', wasm)))) throw Error('Mismatched revision engines')
await unlink(bundle)
for (const file of [
    'fonts/JetBrainsMono.woff2', 'icons/weft-192.png', 'licenses/jetbrains-mono.txt', 'licenses/stb.txt',
]) await cp(join(root, '../static', file), join(outDir, file), { recursive: true })
