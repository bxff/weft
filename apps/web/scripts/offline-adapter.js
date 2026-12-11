import { createHash } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { brotliCompressSync, gzipSync } from 'node:zlib'

async function writeNotebookShell(path, html, preloads) {
    const updated = html.replace('</head>', `${preloads}\n</head>`)
    await Promise.all([
        writeFile(path, updated),
        writeFile(path + '.br', brotliCompressSync(updated)),
        writeFile(path + '.gz', gzipSync(updated)),
    ])
}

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
            const notebookPath = 'build/app/shell/shell.html'
            const shell = await readFile(notebookPath, 'utf8')
            const immutable = `${paths.base}/_app/immutable/`
            const fontPath = `${paths.base}/fonts/`
            const assets = new Set(Array.from(shell.matchAll(/href="([^"]+)"/g), (match) => match[1])
                .filter(path => path.startsWith(immutable) || path.startsWith(fontPath)))

            // The shell preloads its SvelteKit nodes, but Editor.svelte's
            // dynamic React, ReactDOM and Tldraw imports are not in those links.
            const editor = 'src/lib/tldraw/TldrawApp.tsx'
            const node = Object.values(manifest).find(entry => entry.dynamicImports?.includes(editor))
            if (!node || !assets.has(`${paths.base}/${node.file}`)) {
                throw new Error('Cannot identify the notebook editor imports in the offline shell')
            }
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
            for (const child of node.dynamicImports) add(child)

            // Static hosts may serve the generic fallback for direct notebook
            // links. Only request the editor from that fallback for a page URL.
            // The dedicated notebook shell can preload it unconditionally.
            const modules = node.dynamicImports.filter(key => key === editor || manifest[editor].imports?.includes(key))
                .map(key => `${paths.base}/${manifest[key].file}`)
            const route = JSON.stringify(`${paths.base}/app/`)
            const fallbackPreload = `<script>(() => {
                const path = location.pathname, prefix = ${route}
                if (!path.startsWith(prefix) || !/^[^/]+\\/[^/]+\\/?$/.test(path.slice(prefix.length))) return
                for (const href of ${JSON.stringify(modules)}) {
                    const link = document.createElement('link')
                    link.dataset.weftEditorPreload = ''
                    link.rel = 'modulepreload'
                    link.crossOrigin = 'anonymous'
                    link.href = href
                    document.head.append(link)
                }
            })()</script>`
            const notebookLinks = modules.map(href => `<link data-weft-editor-preload rel="modulepreload" crossorigin="anonymous" href="${href}">`).join('\n')
            const fallbackPath = 'build/index.html'
            await Promise.all([
                writeNotebookShell(notebookPath, shell, notebookLinks),
                writeNotebookShell(fallbackPath, await readFile(fallbackPath, 'utf8'), fallbackPreload),
            ])

            // These are the other notebook renderers: native text/shape
            // projection fonts and PDF inside the same editor route.
            for (const child of manifest[editor].dynamicImports ?? []) {
                if (/\/pdf(?:\.worker\.min)?\.mjs(?:\?url)?$/.test(child) ||
                    /\/opentype\.js\/dist\/opentype\.mjs$/.test(child)) add(child)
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
                if (!/^(?:paper-pro|ink-band|ink-display)\.worker-[\w-]+\.js$/.test(worker)) continue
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
