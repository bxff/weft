// A standalone, offline entry. Never package the hosted app, environment
// files, a locally installed font profile or the rest of static/.
import { cp, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { build } from 'vite'

const root = fileURLToPath(new URL('.', import.meta.url))
const outDir = join(root, '../../cli/dist/mac')
const profile = join(root, '../src/lib/tldraw/native-font-profile.generated.json')
if ((await readFile(profile, 'utf8')).trim() !== 'null') throw Error('Build the CLI from a clean checkout without a deployment font profile.')

await build({
    configFile: false, root, publicDir: false, envFile: false,
    build: {
        outDir, emptyOutDir: true, target: 'es2022', reportCompressedSize: false,
        rollupOptions: { output: {
            assetFileNames: asset => asset.names.includes('weft_revisions_bg.wasm')
                ? 'weft_revisions_bg.wasm' : 'assets/[name]-[hash][extname]',
        } },
    },
    esbuild: { jsx: 'automatic', tsconfigRaw: JSON.stringify({ compilerOptions: { jsx: 'react-jsx', verbatimModuleSyntax: true } }) },
    resolve: { alias: { $lib: join(root, '../src/lib') } },
    worker: { format: 'es' },
    plugins: [tailwindcss(), {
        name: 'weft-mac-offline',
        resolveId(id) { if (id === '$env/dynamic/public') return '\0mac-env' },
        load(id) {
            if (id !== '\0mac-env') return
            const env = { PUBLIC_TLDRAW_LICENSE_KEY: process.env.PUBLIC_WEFT_MAC_TLDRAW_LICENSE_KEY }
            return 'export const env = ' + JSON.stringify(env)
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
    'fonts/JetBrainsMono.woff2', 'fonts/JetBrainsMono-Italic.woff2', 'fonts/rm', 'icons/weft-192.png',
    'licenses/jetbrains-mono.txt', 'licenses/noto.txt', 'licenses/stb.txt',
]) await cp(join(root, '../static', file), join(outDir, file), { recursive: true })
