import { createHash } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
/** Add the built notebook's startup dependencies, not a list of all routes.
 * @param {import('@sveltejs/kit').Adapter} adapter */
export function withNotebookOfflineManifest(adapter) {
    return {
        ...adapter,
        /** @param {import('@sveltejs/kit').Builder} builder */
        async adapt(builder) {
            await adapter.adapt(builder)
            const { outDir, version, paths } = builder.config.kit
            const manifest = JSON.parse(await readFile(join(outDir, 'output/client/.vite/manifest.json'), 'utf8'))
            const notebookPath = 'build/library.html'
            const shell = await readFile(notebookPath, 'utf8')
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
            }
            // Pin the client and its WASM, editor chunks and renderers alongside the library.
            add('../../device/revisions/client.ts')
            add('src/lib/tldraw/TldrawApp.tsx')
            for (const [key, entry] of Object.entries(manifest)) {
                if (assets.has(`${paths.base}/${entry.file}`)) {
                    add(key)
                    for (const child of entry.dynamicImports ?? []) {
                        if (/\/(?:react|react-dom)\//.test(child)) add(child)
                    }
                }
                if (/\/(?:pdf(?:\.worker\.min)?\.mjs(?:\?url)?|opentype\.mjs)$/.test(key)) add(key)
            }
            assets.add(`${fontPath}ShantellSans.ttf`)
            for (const [directory, extension] of [['rm', '.woff2'], ['projection', '.woff']]) {
                for (const font of await readdir(`static/fonts/${directory}`)) {
                    if (font.endsWith(extension)) assets.add(`${fontPath}${directory}/${font}`)
                }
            }
            const workers = await readdir('build/_app/immutable/workers')
            const rendererWorkers = []
            for (const worker of workers) {
                if (!/^(?:paper-pro|ink-band)\.worker-[\w-]+\.js$/.test(worker)) continue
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
