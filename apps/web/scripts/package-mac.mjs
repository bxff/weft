// Build the localhost companion separately from Pages. Only the files
// explicitly copied into this directory can become part of the download.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter } from '@zip.js/zip.js'

async function archive(directory) {
    // Unrelated site releases should reuse the verified local download.
    const zip = new ZipWriter(new Uint8ArrayWriter(), {
        useWebWorkers: false, extendedTimestamp: false, lastModDate: new Date(2000, 0, 1),
    })
    const entries = await readdir(directory, { recursive: true, withFileTypes: true })
    const files = entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))
    for (const path of files.sort()) {
        const name = 'payload/' + path.slice(directory.length + 1)
        const bytes = await readFile(path)
        const websiteKey = process.env.PUBLIC_TLDRAW_LICENSE_KEY
        if (websiteKey && bytes.includes(websiteKey)) throw Error('Website configuration in the local client')
        await zip.add(name, new Uint8ArrayReader(bytes))
    }
    return zip.close()
}

// Build the same client for Pages and the isolated two-origin browser test.
export async function buildCompanion(stage, origin) {
    const cwd = fileURLToPath(new URL('../', import.meta.url))
    const directory = join(stage, 'payload')
    await mkdir(directory)
    const copy = (from, to) => copyFile(join(cwd, from), join(directory, to))
    await Promise.all([
        copy('../../device/target/revisions/weft_revisions_bg.wasm', 'weft_revisions_bg.wasm'),
        writeFile(join(directory, 'start.mjs'), "import { runMac } from './mac.mjs'\nawait runMac(process.argv.slice(2))\n"),
        copy('../cli/LICENSE', 'weft-license.txt'),
        copy('node_modules/tldraw/LICENSE.md', 'tldraw-license.md'),
    ])
    execFileSync('bun', ['build', '../cli/src/mac.ts', '--target=node', '--minify',
        '--outfile=' + join(directory, 'mac.mjs')], { cwd, stdio: 'inherit' })
    execFileSync(process.execPath, ['mac/build.mjs', directory], {
        cwd, env: { ...process.env, WEFT_MAC_EDITOR_ORIGIN: origin },
        stdio: 'inherit',
    })
    return directory
}

export async function packageMac() {
    const path = 'build/mac.sh'
    const script = await readFile(path, 'utf8')
    const origin = script.match(/^    website='(https:\/\/weft\.page|http:\/\/(?:127\.0\.0\.1|localhost):[1-9]\d{0,4})'$/m)?.[1]
    if (!origin || !script.includes("archive=''")) throw Error('Missing Mac installer configuration')
    const stage = await mkdtemp(join(tmpdir(), 'weft-mac-'))
    try {
        const directory = await buildCompanion(stage, origin)
        // A piped shell has no script file to copy. Ship the same launcher
        // inside the verified ZIP and fill in its digest at install time.
        await writeFile(join(directory, 'try-weft'), script)
        const bytes = await archive(directory)
        const digest = createHash('sha256').update(bytes).digest('hex')
        await writeFile('build/weft-mac-' + digest + '.zip', bytes)
        // adapter-static may already have generated compressed variants.
        const installer = script.replace("archive=''", "archive='" + digest + "'")
        await Promise.all([
            writeFile(path, installer),
            writeFile(path + '.gz', gzipSync(installer)),
            writeFile(path + '.br', brotliCompressSync(installer)),
        ])
    } finally {
        await rm(stage, { recursive: true, force: true })
    }
}
