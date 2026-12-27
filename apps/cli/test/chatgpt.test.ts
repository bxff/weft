import { expect, test } from 'bun:test'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { Schema } from 'effect'
import { decode } from 'fast-png'
import { startCloud } from '../../cloud/src/server'
import { testDatabase } from '../../cloud/test/postgres'
import { init, Library, MemoryStorage } from '../../../device/revisions/client'
import { previousDirectory } from '../../../device/revisions/previous-directory.fixture'
import { create_api_key, Vault } from '../../../device/target/revisions/weft_revisions.js'
import standalone from '../../../packages/rm-format/src/wasm.generated'
import { edits, ops } from '../src/ink'
import { scene } from '../src/scene'

test('the extracted ChatGPT plugin reads one notebook over stdio and refuses broader access', async () => {
    const cli = join(import.meta.dir, '..')
    // tldraw skips its user-preference BroadcastChannel in test mode. A
    // production bundle must also exit after a rejected config or stdin EOF.
    execFileSync(process.execPath, ['--no-env-file', 'run', 'build:chatgpt'], {
        cwd: cli, env: { ...process.env, NODE_ENV: 'production' },
    })
    // No workspace dependencies, inherited credentials or real home directory.
    const home = mkdtempSync(join(tmpdir(), 'weft desktop '))
    const root = join(home, 'plugin')
    const config = join(home, '.config', 'weft', 'chatgpt.json')
    const keyFile = join(home, 'private key')
    const client = new Client({ name: 'desktop-test', version: '1' })
    await using db = await testDatabase()
    const relay = await startCloud({ db: db.url, port: 0, testLocal: true })
    const origin = 'http://127.0.0.1:' + relay.port
    let library: Library | undefined
    try {
        const zip = join(cli, 'dist', 'weft-chatgpt.zip')
        const entries = execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).trim().split('\n')
        expect(entries.sort()).toEqual([
            'LICENSE', 'README.md', 'assets/weft.png', 'mcp.json', 'plugin.json', 'server.mjs',
            'dist/package.json', 'dist/mcp.js', 'dist/weft_revisions_bg.wasm', 'dist/tldraw-license.md',
            'dist/fonts/ShantellSans.ttf', 'dist/fonts/WeftOverlayMono.woff', 'dist/fonts/WeftOverlaySans.woff',
            'dist/fonts/WeftOverlaySerif.woff', 'dist/fonts/ibm-plex.txt', 'dist/fonts/shantell-sans.txt',
        ].sort())
        execFileSync('unzip', ['-q', zip, '-d', root])
        for (const bundle of [join(cli, 'dist/cli.js'), join(cli, 'dist/mcp.js'), join(root, 'dist/mcp.js')]) {
            const bytes = readFileSync(bundle)
            expect(bytes.includes(standalone.slice(0, 128))).toBeFalse()
        }
        const load = (file: string) => JSON.parse(readFileSync(join(root, file), 'utf8'))
        expect(load('plugin.json').name).toBe('weft')
        expect(load('dist/package.json').type).toBe('module')
        const { mcpServers } = load('mcp.json')
        expect(mcpServers).toEqual({ weft: {
            type: 'stdio', command: 'node', args: ['${PLUGIN_ROOT}/server.mjs'], cwd: '${PLUGIN_ROOT}',
        } })
        const { command, args, cwd } = mcpServers.weft
        const expand = (value: string) => value.replace('${PLUGIN_ROOT}', root)
        const launch = { command, args: args.map(expand), cwd: expand(cwd) }
        await init({ module_or_path: await Bun.file(join(root, 'dist/weft_revisions_bg.wasm')).arrayBuffer() })
        const account = await relay.store.mintApiKey('user', 'desktop-test')
        library = await Library.create(origin, async () => account.key, new MemoryStorage())
        const hidden = await library.createItem('notebook', 'Unrelated')
        const document = await library.createItem('notebook', 'Field notes')
        const { book, tip } = await library.open(document)
        let page: string
        let revision: string
        try {
            page = (await book.pages(tip))[0]!
            const earlier = await book.updateText(tip, page, 'Draft meeting place')
            const typed = await book.updateText(earlier.revision, page, 'Meet at the pier')
            const view = scene(await book.page(typed.revision, page, true))
            const drawing = Schema.decodeUnknownSync(ops)([{
                type: 'draw', layer: view.layers[0]!.id, brush: 'ballpoint', color: 'black', thicknessScale: 1,
                pressure: 1, strokes: [{ points: [[5, 12], [105, 12]] }],
            }])
            revision = (await book.updateInk(typed.revision, page, edits(view, drawing))).revision
        } finally { book.close() }
        const key = library.apiKey(account.key)
        writeFileSync(keyFile, key + '\n', { mode: 0o600 })
        const valid = { document, relay: origin, keyFile }
        const env = { HOME: home, PATH: process.env.PATH!, WEFT_RELAY: origin,
            WEFT_DOCUMENT_ID: hidden, WEFT_API_KEY_FILE: keyFile }
        const reject = (args: string[] = []) => {
            const result = spawnSync(command, [...launch.args, ...args], {
                env, cwd: launch.cwd, encoding: 'utf8', timeout: 5000, input: '',
            })
            expect(result.error).toBeUndefined()
            expect(result.status).toBe(1)
            expect(result.stdout).toBe('')
            expect(result.stderr).toMatch(/^Weft could not start\..*\n$/)
            expect(result.stderr).not.toContain(account.key)
            expect(result.stderr).not.toContain(key)
            expect(result.stderr).not.toContain(home)
        }
        mkdirSync(join(home, '.config', 'weft'), { recursive: true })
        const configure = (value: unknown) => writeFileSync(config, JSON.stringify(value), { mode: 0o600 })
        reject()
        const internal = join(root, 'misplaced-key')
        writeFileSync(internal, key, { mode: 0o600 })
        for (const invalid of [{ relay: origin, keyFile }, { ...valid, document: '' }, { ...valid, document: [document, hidden] },
            { ...valid, document: document + '\0' + hidden }, { ...valid, keyFile: internal },
            { ...valid, keyFile: '-' }, { ...valid, keyFile: './key' }, { ...valid, write: true },
            { ...valid, relay: origin + '/other' }, { ...valid, relay: 'http://example.invalid' }]) {
            configure(invalid)
            reject()
        }
        rmSync(internal)
        configure(valid)
        reject(['--write'])
        chmodSync(config, 0o644)
        reject()
        chmodSync(config, 0o600)
        chmodSync(keyFile, 0o644)
        reject()
        chmodSync(keyFile, 0o600)
        const eof = spawnSync(command, launch.args, {
            env, cwd: launch.cwd, encoding: 'utf8', timeout: 5000, input: '',
        })
        expect(eof.error).toBeUndefined()
        expect(eof.status).toBe(0)
        expect(eof.stdout).toBe('')
        expect(eof.stderr).toBe('')
        await client.connect(new StdioClientTransport({ ...launch, env }))
        expect(client.getServerVersion()?.name).toBe('weft')
        const { tools } = await client.listTools()
        expect(tools.map(tool => tool.name).sort()).toEqual(['get_brushes', 'list_documents', 'list_pages',
            'page_history', 'preview_ops', 'read_page', 'read_text', 'render_ink'])
        expect(tools.every(tool => tool.annotations?.readOnlyHint)).toBe(true)
        const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })
        const read = async (name: string, args: Record<string, unknown>) => {
            const response = await call(name, args)
            const result = response.content[0]
            if (response.isError || result?.type !== 'text') throw Error('Unexpected response from ' + name)
            expect(result.text).not.toContain(hidden)
            expect(result.text).not.toContain('Unrelated')
            return JSON.parse(result.text)
        }
        expect((await read('list_documents', {})).items).toEqual([expect.objectContaining({ document, name: 'Field notes' })])
        expect((await read('list_documents', { query: 'Unrelated' })).items).toEqual([])
        expect((await call('list_pages', { document: hidden })).isError).toBe(true)
        expect((await read('list_pages', { document })).items[0].page).toBe(page)
        const target = { document, page }
        expect((await read('read_text', target)).text).toBe('Meet at the pier')
        const history = await read('page_history', target)
        expect((await read('read_text', { ...target, source: history.items[2].id })).text).toBe('Draft meeting place')
        expect((await read('read_page', target)).strokes.total).toBe(1)
        const image = (await call('render_ink', { ...target,
            viewport: { x: 0, y: 0, width: 120, height: 120, scale: 1 } })).content[1]
        if (image?.type !== 'image') throw Error('Expected a visual read')
        expect(image.mimeType).toBe('image/png')
        const png = decode(Buffer.from(image.data, 'base64'))
        expect([png.width, png.height]).toEqual([120, 120])
        expect(png.data.some(value => value === 0)).toBe(true)
        await expect(call('replace_text', { ...target, revision, text: 'Changed' })
            .then(reply => !!reply.isError, () => true)).resolves.toBe(true)
        expect((await read('list_pages', { document })).revision).toBe(revision)
        await relay.store.revoke('user', 'apikey', account.id)
        expect((await call('list_documents', {})).isError).toBe(true)

        // Even listing an unrelated UUID used to publish the old directory and
        // its hidden book before the MCP document filter could run.
        const [initial, , listing] = previousDirectory
        const user = 'legacy', directory = '03'.repeat(16), scope = '01'.repeat(16)
        const token = (await relay.store.mintApiKey(user, 'desktop-test')).key
        const anchor = Vault.id(listing)
        await db.sql`INSERT INTO legacy_ciphertext VALUES
            (${user},${directory},1,${directory},'new',${anchor},${listing}),
            (${user},${scope},1,${scope},'new',${Vault.id(initial)},${initial})`
        const profile = JSON.stringify({ version: 2, library: directory, key: '04'.repeat(32), relay: origin, revision: anchor })
        writeFileSync(keyFile, create_api_key(new TextEncoder().encode(profile), origin, token))
        const streams = () => db.sql`SELECT stream FROM pack_streams WHERE user_id=${user}`
        expect(await streams()).toHaveLength(0)
        const legacy = new Client({ name: 'desktop-legacy-test', version: '1' })
        try {
            await legacy.connect(new StdioClientTransport({ ...launch, env }))
            const result = await legacy.callTool({ name: 'list_documents', arguments: {} })
            expect(await streams()).toHaveLength(0)
            expect(result.isError).toBe(true)
        } finally { await legacy.close() }
        // Prove the source was valid when a separate client explicitly imports it.
        const imported = await Library.recover(profile, origin, async () => token, new MemoryStorage(), undefined,
            'online', { convert: true })
        imported.close()
        expect(await streams()).toHaveLength(2)
    } finally {
        await client.close()
        library?.close()
        await relay.stop()
        rmSync(home, { recursive: true, force: true })
    }
}, 60_000)
