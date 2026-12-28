import { createHash } from 'node:crypto'
import { readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { macEditorHeaders } from '../src/lib/mac-editor-headers.js'
import { packageMac } from './package-mac.mjs'
/** Add the built notebook's startup dependencies, not a list of all routes.
 * @param {import('@sveltejs/kit').Adapter} adapter */
export function withNotebookOfflineManifest(adapter) {
    return {
        ...adapter,
        /** @param {import('@sveltejs/kit').Builder} builder */
        async adapt(builder) {
            await adapter.adapt(builder)
            await packageMac()
            const headers = Object.entries(macEditorHeaders).map(([k, v]) => `  ${k}: ${v}`)
            await writeFile('build/_headers', `\n/mac-editor\n${headers.join('\n')}\n`, { flag: 'a' })
            if (process.env.PUBLIC_WEFT_HIDE_BLOG === '1') {
                // Pages would otherwise serve the SPA fallback for old blog links.
                await writeFile('build/_redirects', '/blog / 302\n/blog/* / 302\n', { flag: 'ax' })
                await rm('build/posts', { recursive: true, force: true })
            }
            const { outDir, version, paths } = builder.config.kit
            const manifest = JSON.parse(await readFile(join(outDir, 'output/client/.vite/manifest.json'), 'utf8'))
            // Stage both entry points even when the first Mac tab closes
            // before its PerformanceObserver can tell the worker what ran.
            const shell = (await Promise.all(['library', 'mac-editor'].map(route =>
                readFile(`build/${route}.html`, 'utf8')))).join('\n')
            const immutable = `${paths.base}/_app/immutable/`
            const fontPath = `${paths.base}/fonts/`
            const assets = new Set(Array.from(shell.matchAll(/href="([^"]+)"/g), (match) => match[1])
                .filter(path => path.startsWith(immutable) || path.startsWith(fontPath)))

            const visited = new Set()
            function add(key) {
                if (visited.has(key)) return
                visited.add(key)
                const entry = manifest[key]
                if (!entry) throw new Error(`Missing offline editor module: ${key}`)
                for (const file of [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])]) {
                    const path = `${paths.base}/${file}`
                    if (path.startsWith(immutable)) assets.add(path)
                }
                for (const child of entry.imports ?? []) add(child)
                for (const child of entry.dynamicImports ?? []) {
                    if (child.startsWith('../../device/revisions/') ||
                        /^src\/lib\/branches\/.+\.ts$/.test(child) || child === 'src/lib/pdf-render.ts') add(child)
                }
            }
            // Vite can split the notebook client into a shared chunk when
            // both the Library and the share route import it. React DOM also
            // has a "client" chunk, so identify the notebook by its imports.
            const client = '../../device/revisions/client.ts'
            const shared = Object.keys(manifest).find(key => manifest[key].name === 'client' &&
                manifest[key].dynamicImports?.includes('../../device/revisions/branch-log.ts'))
            add(manifest[client] ? client : shared ?? client)
            add('../../device/target/revisions/weft_revisions_bg.wasm')
            // The page reader shares editor helpers with the main canvas.
            // Rollup can then key the dynamic entry by its generated chunk.
            const editor = 'src/lib/tldraw/TldrawApp.tsx'
            add(Object.keys(manifest).find(key => manifest[key].name === 'TldrawApp' &&
                manifest[key].isDynamicEntry) ?? editor)
            // A first native paste must also work after an offline reload.
            add('src/lib/tldraw/native-page-paste.ts')
            for (const [key, entry] of Object.entries(manifest)) {
                if (assets.has(`${paths.base}/${entry.file}`)) {
                    add(key)
                    for (const child of entry.dynamicImports ?? []) {
                        if (/\/(?:react|react-dom)\//.test(child)) add(child)
                    }
                }
                if (/\/pdf(?:\.worker\.min)?\.mjs(?:\?url)?$/.test(key)) add(key)
            }
            for (const font of await readdir('static/fonts/rm')) {
                if (font.endsWith('.woff2')) assets.add(`${fontPath}rm/${font}`)
            }
            const workers = await readdir('build/_app/immutable/workers')
            const rendererWorkers = []
            for (const worker of workers) {
                if (!/^(?:paper-pro|ink-band|read-paper)\.worker-[\w-]+\.js$/.test(worker)) continue
                const path = immutable + 'workers/' + worker
                rendererWorkers.push(path)
                assets.add(path)
            }
            const profile = JSON.parse(await readFile('src/lib/tldraw/native-font-profile.generated.json', 'utf8'))
            if (profile?.notesRaster) {
                const { fontBase, wasmUrl, faces } = profile.notesRaster
                assets.add(paths.base + wasmUrl)
                for (const face of faces) assets.add(paths.base + fontBase + face + '.ttf')
            }
            const stablePaths = [
                `${paths.base}/_app/env.js`,
                ...rendererWorkers,
                ...[...assets].filter(path => path.startsWith(fontPath)),
            ]
            const stableHashes = Object.fromEntries(await Promise.all(stablePaths.map(async path => [
                path,
                createHash('sha256').update(await readFile(join('build', path.slice(paths.base.length)))).digest('hex'),
            ])))
            await writeFile('build/_app/offline-notebook.json', JSON.stringify({
                version: version.name,
                assets: [...assets].sort(),
                stableHashes,
            }))
        },
    }
}
