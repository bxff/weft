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

            // These are the other notebook renderers: native text/shape
            // projection fonts and PDF inside the same editor route.
            for (const child of manifest[editor].dynamicImports ?? []) {
                if (/\/pdf(?:\.worker\.min)?\.mjs(?:\?url)?$/.test(child)) add(child)
            }
            assets.add(`${fontPath}ShantellSans.ttf`)
            for (const [directory, extension] of [['rm', '.ttf'], ['projection', '.woff']]) {
                for (const font of await readdir(`static/fonts/${directory}`)) {
                    if (font.endsWith(extension)) assets.add(`${fontPath}${directory}/${font}`)
                }
            }
            const stablePaths = [`${paths.base}/_app/env.js`, ...[...assets].filter(path => path.startsWith(fontPath))]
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
