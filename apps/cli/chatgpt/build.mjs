import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../', import.meta.url))
const stage = mkdtempSync(join(cli, 'dist/chatgpt-'))
const archive = 'weft-chatgpt.zip'
try {
    // Never walk a user's workspace, previous package or local configuration.
    const files = []
    function add(file, source = file) {
        const from = join(cli, source)
        const to = join(stage, file)
        if (!lstatSync(from).isFile()) throw Error('Expected a regular file: ' + source)
        mkdirSync(dirname(to), { recursive: true })
        copyFileSync(from, to)
        chmodSync(to, 0o644)
        files.push(file)
    }
    for (const file of ['plugin.json', 'mcp.json', 'server.mjs', 'README.md']) add(file, 'chatgpt/' + file)
    add('assets/weft.png', '../web/static/icons/weft-512.png')
    add('LICENSE')
    add('dist/weft_revisions_bg.wasm')
    add('dist/tldraw-license.md')
    for (const font of ['ShantellSans.ttf', 'WeftOverlaySans.woff', 'WeftOverlayMono.woff', 'WeftOverlaySerif.woff',
        'ibm-plex.txt', 'shantell-sans.txt']) add('dist/fonts/' + font)
    // Opening a previous account can publish every book before MCP applies
    // the document filter. Retire that path only for this read-only build.
    // Bun needs the entire object because the SDK uses import.meta.env?.KEY.
    execFileSync('bun', ['--no-env-file', 'build', 'src/mcp.ts', '--target=node', '--minify', '--external=pdfjs-dist',
        // This stdio server has no browser profile. tldraw's preference channel
        // otherwise owns a MessagePort that keeps Node alive after disconnect.
        '--define', 'BroadcastChannel=undefined',
        '--define', 'localStorage=undefined', '--define', 'sessionStorage=undefined',
        '--define', 'import.meta.env={"WEFT_LEGACY_IMPORT":"0"}', '--outfile=' + join(stage, 'dist/mcp.js')], { cwd: cli })
    files.push('dist/mcp.js')
    // Node 22.2 needs an explicit module type for the bundled .js entry.
    writeFileSync(join(stage, 'dist/package.json'), '{"private":true,"type":"module"}\n')
    execFileSync('zip', ['-q', '-X', archive, ...files, 'dist/package.json'], { cwd: stage, env: { PATH: process.env.PATH } })
    renameSync(join(stage, archive), join(cli, 'dist', archive))
} finally { rmSync(stage, { recursive: true, force: true }) }
