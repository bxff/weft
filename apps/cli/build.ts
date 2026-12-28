import { resolve } from 'node:path'

const pluginOutput = process.argv[2]
const codec = resolve(import.meta.dir, '../../packages/rm-format/src/codec.ts')
const revisions = resolve(import.meta.dir, '../../device/target/revisions/weft_revisions.js')

async function bundle(entry: 'cli' | 'mcp') {
    const installer = entry === 'cli'
    // MCP initializes revisions before opening a page. Only the separate
    // capture verifier needs its own synchronous initialization.
    const runtime = installer ? resolve(import.meta.dir, 'src/capture-codec.ts') : revisions
    const build = await Bun.build({
        entrypoints: ['src/' + entry + '.ts'],
        outdir: pluginOutput ?? 'dist',
        target: 'node',
        minify: !installer,
        packages: installer ? 'external' : 'bundle',
        external: installer ? [] : ['pdfjs-dist'],
        // Opening a previous account can publish every book before MCP applies
        // the document filter. Retire that path only for the read-only plugin.
        // Its stdio server must also exit without a browser preference channel.
        define: pluginOutput ? {
            BroadcastChannel: 'undefined',
            localStorage: 'undefined',
            sessionStorage: 'undefined',
            // Bun needs the whole object for import.meta.env?.KEY.
            'import.meta.env': '{"WEFT_LEGACY_IMPORT":"0"}',
        } : {},
        plugins: [{
            name: 'weft-page-codec',
            setup(builder) {
                builder.onResolve({ filter: /^\.\/standalone-codec\.js$/ }, args => {
                    if (args.importer === codec) return { path: runtime }
                })
            },
        }],
    })
    if (!build.success) throw new AggregateError(build.logs, 'Failed to build ' + entry)
}

if (!pluginOutput) await bundle('cli')
await bundle('mcp')
