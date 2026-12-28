// Two independent clients. Never bundle the hosted app, its deployment
// configuration, a locally staged tablet font profile or all of static/.
import { cp, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import { build } from 'vite'

const root = fileURLToPath(new URL('.', import.meta.url))
// Only the package builder passes a fresh payload directory. Never clear
// an arbitrary directory from the process environment.
const payload = process.argv[2]
if (payload && !payload.endsWith('/payload')) throw Error('Expected a staging directory')
const dist = payload || join(root, '../../cli/dist')
const locales = join(root, '../node_modules/@tldraw/assets/translations')
const languages = JSON.parse(await readFile(join(locales, 'languages.json'), 'utf8'))
const license = process.env.WEFT_MAC_TLDRAW_LICENSE_KEY?.trim() || ''
if (process.env.WEFT_MAC_TLDRAW_LICENSE_KEY && !license) throw Error('Empty Mac SDK license.')
const wasm = 'weft_revisions_bg.wasm'

async function client(editor) {
    const outDir = join(dist, editor ? 'mac-editor' : 'mac')
    await build({
        configFile: false, root: editor ? join(root, 'embedded') : root, publicDir: false, envFile: false,
        define: { 'import.meta.env.WEFT_MAC_EDITOR': JSON.stringify('1') },
        build: {
            outDir, emptyOutDir: !payload, target: 'es2022', reportCompressedSize: false,
            rollupOptions: { output: {
                assetFileNames: asset => asset.names.includes(wasm) ? wasm : 'assets/[name]-[hash][extname]',
            } },
        },
        esbuild: { jsx: 'automatic', tsconfigRaw: JSON.stringify({ compilerOptions: { jsx: 'react-jsx', verbatimModuleSyntax: true } }) },
        resolve: { alias: { $lib: join(root, '../src/lib') } },
        worker: { format: 'es' },
        plugins: [editor && tailwindcss(), {
            name: 'weft-mac-site-boundary', enforce: 'pre',
            resolveId(id) {
                if (editor && id === '$env/dynamic/public') return '\0weft-mac-config'
                if (editor && id === './native-font-profile.generated.json') return '\0weft-mac-profile'
            },
            load(id) {
                if (id === '\0weft-mac-config') return 'export const env = ' + JSON.stringify({ PUBLIC_TLDRAW_LICENSE_KEY: license })
                if (id === '\0weft-mac-profile') return 'export default null'
            },
            generateBundle(_, bundle) {
                let includesKey = false
                for (const file of Object.values(bundle)) {
                    if (file.type !== 'chunk') continue
                    if (license && file.code.includes(license)) includesKey = true
                    for (const id of Object.keys(file.modules)) {
                        if (id.includes('native-font-profile.generated') || id.includes('/src/routes/'))
                            throw Error('Website data in the Mac application — ' + id)
                        if (!editor && /\/node_modules\/(?:tldraw|@tldraw\/editor)\//.test(id))
                            throw Error('The Mac library must stay separate from the editor')
                    }
                }
                if (license && includesKey !== editor)
                    throw Error('Only the editor bundle should contain the configured tldraw key')
            },
        }],
    })
    // The server exposes just this one copy of the engine to both clients.
    const bundle = join(outDir, wasm)
    if (!(await readFile(bundle)).equals(await readFile(join(dist, wasm)))) throw Error('Mismatched revision engines')
    await unlink(bundle)
    for (const file of editor ? [
        'fonts/JetBrainsMono.woff2', 'fonts/JetBrainsMono-Italic.woff2',
        'fonts/rm/NotoSans-Regular.woff2', 'fonts/rm/NotoSans-Italic.woff2',
        'fonts/rm/NotoSans-Bold.woff2', 'fonts/rm/NotoSans-BoldItalic.woff2',
        'fonts/rm/NotoSerif-Regular.woff2', 'fonts/rm/NotoSerif-Bold.woff2',
        'licenses/ibm-plex.txt', 'licenses/shantell-sans.txt', 'licenses/noto.txt',
    ] : [
        'fonts/JetBrainsMono.woff2', 'icons/weft-192.png', 'licenses/jetbrains-mono.txt', 'licenses/stb.txt',
    ]) await cp(join(root, '../static', file), join(outDir, file))
    if (editor) for (const { locale } of languages) {
        const file = locale + '.json'
        await cp(join(locales, file), join(outDir, 'translations', file))
    }
}

await client(false)
await client(true)
