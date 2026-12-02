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
            // Bundle the font and shaping notices in one precompressed offline asset.
            const notices = []
            for (const name of (await readdir('static/licenses')).filter(name => name.endsWith('.txt')).sort()) {
                notices.push(name + '\n\n' + await readFile(join('static/licenses', name), 'utf8'))
            }
            await writeFile(join(builder.getClientDirectory(), 'licenses/notebook.txt'), notices.join('\n\n'))
            await adapter.adapt(builder)
            const { outDir, version, paths } = builder.config.kit
            const manifest = JSON.parse(await readFile(join(outDir, 'output/client/.vite/manifest.json'), 'utf8'))
            const shell = await readFile('build/app/shell/shell.html', 'utf8')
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

            // A notebook first opened with Latin text can acquire a different
            // script while offline. Include the editor's deferred renderers
            // (including the HarfBuzz JS and WASM chunks) in the same release.
            for (const child of manifest[editor].dynamicImports ?? []) add(child)
            assets.add(`${fontPath}ShantellSans.ttf`)
            for (const directory of ['rm', 'weft-text', 'weft-fallback', 'weft-missing', 'weft-shaping']) {
                for (const font of await readdir(join('static/fonts', directory))) {
                    if (/\.(?:[ot]tf|ttc|woff2?)$/.test(font)) assets.add(`${fontPath}${directory}/${font}`)
                }
            }
            assets.add(`${paths.base}/licenses/notebook.txt`)
            const stablePaths = [`${paths.base}/_app/env.js`, ...[...assets].filter(path => !path.startsWith(immutable))]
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
