import { expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { backupLibrary } from '../src/backup'

const journal = '00d41001-0053-4602-96e9-264c976f1d48'
const pdf = '00d41002-0053-4602-96e9-264c976f1d48'
const folder = '00d41003-0053-4602-96e9-264c976f1d48'
const second = '00d41004-0053-4602-96e9-264c976f1d48'

function entry(id: string, name: string, extra = {}) {
    return { ID: id, VissibleName: name, Parent: '', Type: 'DocumentType', Version: 1, ...extra }
}

// Tiny synthetic deflated stock-shaped ZIPs; no user's notes or OS ZIP tool.
function archive(id: string, original?: 'pdf' | 'epub' | 'missing-pdf', failCrc = false) {
    const local: Buffer[] = []
    const central: Buffer[] = []
    let offset = 0
    const members = [`${id}.metadata`, `${id}.content`, `${id}/old-page.rm`]
    if (original && original !== 'missing-pdf') members.push(`${id}.${original}`)
    for (const name of members) {
        const filename = Buffer.from(name)
        const data = Buffer.from(name.endsWith('.metadata') ? '{"type":"DocumentType"}'
            : name.endsWith('.content') ? JSON.stringify({ fileType: original === 'missing-pdf' ? 'pdf' : original ?? 'notebook' })
            : '{}')
        const compressed = deflateRawSync(data)
        const header = Buffer.alloc(30)
        header.writeUInt32LE(0x04034b50)
        header.writeUInt16LE(20, 4)
        header.writeUInt16LE(8, 8)
        header.writeUInt32LE(crc32(data) + Number(failCrc), 14)
        header.writeUInt32LE(compressed.length, 18)
        header.writeUInt32LE(data.length, 22)
        header.writeUInt16LE(filename.length, 26)
        local.push(header, filename, compressed)
        const index = Buffer.alloc(46)
        index.writeUInt32LE(0x02014b50)
        header.copy(index, 6, 4, 30)
        index.writeUInt32LE(offset, 42)
        central.push(index, filename)
        offset += header.length + filename.length + compressed.length
    }
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50)
    end.writeUInt16LE(members.length, 8)
    end.writeUInt16LE(members.length, 10)
    end.writeUInt32LE(Buffer.concat(central).length, 12)
    end.writeUInt32LE(offset, 16)
    return Buffer.concat([...local, ...central, end])
}

async function withTablet(
    respond: (path: string) => Response,
    run: (origin: string, path: string, requests: string[]) => Promise<void>,
) {
    const dir = await mkdtemp(join(tmpdir(), 'weft-usb-test-'))
    const requests: string[] = []
    const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(request) {
            expect(request.method).toBe('GET')
            expect(request.headers.get('authorization')).toBeNull()
            expect(request.headers.get('cookie')).toBeNull()
            const path = new URL(request.url).pathname
            requests.push(path)
            return respond(path)
        },
    })
    try {
        await run(server.url.origin, join(dir, 'backup'), requests)
    } finally {
        server.stop(true)
        await rm(dir, { recursive: true, force: true })
    }
}

async function runCli(origin: string, ...options: string[]) {
    const child = Bun.spawn([
        process.execPath, '--preload', join(import.meta.dir, 'backup-fixture-preload.ts'),
        join(import.meta.dir, '../src/cli.ts'), 'backup', ...options,
    ], { env: { ...process.env, WEFT_TEST_USB_FIXTURE: origin }, stdout: 'pipe', stderr: 'pipe' })
    const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    return { code, stdout, stderr }
}

test('scans recursively without downloading or writing files', async () => {
    await withTablet((path) => {
        if (path === '/documents/') return Response.json([entry(folder, 'nested', { Type: 'CollectionType' })])
        if (path === `/documents/${folder}`) return Response.json([
            entry(journal, 'Old notebook', { Parent: folder, sizeInBytes: '1234' }),
            entry(pdf, 'Missing size', { Parent: folder, sizeInBytes: '' }),
        ])
        throw Error('Scan unexpectedly downloaded a document')
    }, async (origin, output, requests) => {
        const result = await runCli(origin, '--dry-run', '--output', output)
        expect(result.code).toBe(0)
        expect(result.stderr).toBe('')
        expect(result.stdout).toContain('1,234 bytes (size unknown for 1 file(s))')
        expect(result.stdout).toContain('Scan only: no archives downloaded.')
        expect(requests).toEqual(['/documents/', `/documents/${folder}`])
        await expect(readdir(output)).rejects.toThrow('ENOENT')
    })
})

test('saves native documents byte-for-byte, handles names and does not overwrite old backups', async () => {
    const noteBytes = archive(journal)
    const pdfBytes = archive(pdf, 'pdf')
    const secondBytes = archive(second)
    await withTablet((path) => {
        if (path === '/documents/') return Response.json([
            entry(folder, 'AUX', { Type: 'CollectionType' }),
            entry(journal, 'old/name'),
            entry(second, 'OLD\\NAME'),
        ])
        if (path === `/documents/${folder}`) return Response.json([
            entry(pdf, '../annotated', { Parent: folder, fileType: 'pdf' }),
        ])
        if (path === `/download/${journal}/rmdoc`) return new Response(noteBytes)
        if (path === `/download/${pdf}/rmdoc`) return new Response(pdfBytes)
        if (path === `/download/${second}/rmdoc`) return new Response(secondBytes)
        throw Error('unexpected request')
    }, async (origin, output, requests) => {
        const result = await runCli(origin, '--output', output)
        expect(result.code).toBe(0)
        expect(result.stderr).toBe('')
        expect(result.stdout).toContain('Saved 3 of 3 file(s)')
        const report = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'))
        expect(report.downloadComplete).toBe(true)
        expect(report.saved).toBe(3)
        expect(report.totalArchiveBytes).toBe(noteBytes.length + pdfBytes.length + secondBytes.length)
        expect(report.folders[0].sourcePath).toEqual(['AUX'])
        expect(report.folders[0].localPath).toBe('library/_AUX')
        expect(report.documents.map((x: any) => x.document.sourcePath)).toEqual([
            ['old/name'], ['OLD\\NAME'], ['AUX', '../annotated'],
        ])
        expect(await readFile(join(output, report.documents[0].document.localPath))).toEqual(noteBytes)
        expect(await readFile(join(output, report.documents[1].document.localPath))).toEqual(secondBytes)
        expect(await readFile(join(output, report.documents[2].document.localPath))).toEqual(pdfBytes)
        expect(requests.filter((p) => p === '/documents/')).toHaveLength(2)
        await expect(backupLibrary({ output }, origin)).rejects.toThrow('Choose a new folder')
        expect(await readFile(join(output, report.documents[0].document.localPath))).toEqual(noteBytes)
    })
})

test('rejects ZIPs with corrupt data, missing PDF assets or wrong document IDs; never follows redirects', async () => {
    await withTablet((path) => {
        if (path === '/documents/') return Response.json([
            entry(journal, 'bad checksum'), entry(pdf, 'missing PDF'),
            entry(second, 'wrong archive'), entry('00d41005-0053-4602-96e9-264c976f1d48', 'redirect'),
        ])
        if (path === `/download/${journal}/rmdoc`) return new Response(archive(journal, undefined, true))
        if (path === `/download/${pdf}/rmdoc`) return new Response(archive(pdf, 'missing-pdf'))
        if (path === `/download/${second}/rmdoc`) return new Response(archive(journal))
        return new Response('not local', { status: 302, headers: { Location: '/must-not-follow' } })
    }, async (origin, output, requests) => {
        expect(await backupLibrary({ output }, origin)).toBe(false)
        const report = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'))
        expect(report.downloadComplete).toBe(false)
        expect(report.documents.map((x: any) => x.error)).toEqual([
            'Archive checksum did not match',
            'Archive is missing the original document',
            'Archive is missing native document metadata or content',
            'USB interface returned HTTP 302',
        ])
        expect(requests).not.toContain('/must-not-follow')
        expect(await readdir(join(output, 'library'))).toEqual([])
    })
})

test('keeps duplicate long Unicode names valid on decomposing filesystems', async () => {
    const name = '👩'.repeat(60)
    await withTablet((path) => {
        if (path === '/documents/') return Response.json([entry(journal, name), entry(pdf, name)])
        return new Response(archive(path.split('/')[2]!))
    }, async (origin, output) => {
        expect(await backupLibrary({ output }, origin)).toBe(true)
        const files = await readdir(join(output, 'library'))
        expect(files).toHaveLength(2)
        expect(files.every((file) => Buffer.byteLength(file.normalize('NFD')) <= 255)).toBe(true)
        const report = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'))
        expect(report.documents.map((row: any) => row.document.sourcePath)).toEqual([[name], [name]])
    })
})

test('fails closed on an inaccessible folder or an empty root', async () => {
    for (const rows of [[], [entry(folder, 'unavailable', { Type: 'CollectionType' })]]) {
        await withTablet((path) => path === '/documents/' ? Response.json(rows) : new Response('Offline', { status: 503 }),
            async (origin, output) => {
                await expect(backupLibrary({ output }, origin)).rejects.toThrow(rows.length ? 'Could not list "unavailable"' : 'No documents found')
                await expect(readdir(output)).rejects.toThrow('ENOENT')
            },
        )
    }
})

test('a file changing while the USB export runs prevents a complete backup report', async () => {
    let version = 0
    await withTablet((path) => path === '/documents/' ? Response.json([entry(journal, 'edited', { Version: ++version })])
        : new Response(archive(journal)), async (origin, output) => {
        expect(await backupLibrary({ output }, origin)).toBe(false)
        const report = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'))
        expect(report.downloadComplete).toBe(false)
        expect(report.verificationError).toContain('changed during backup')
        expect(report.saved).toBe(1)
    })
})

test('a cut-off USB response does not leave a published or partial archive', async () => {
    const data = archive(journal)
    await withTablet((path) => {
        if (path === '/documents/') return Response.json([entry(journal, 'interrupted')])
        return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(data.subarray(0, 32))
                setTimeout(() => controller.error(Error('fixture disconnected')), 20)
            },
        }), { headers: { 'Content-Length': String(data.length + 10_000) } })
    }, async (origin, output) => {
        const result = await runCli(origin, '--output', output)
        expect(result.code).toBe(1)
        expect(result.stderr).toContain('NOT backed up')
        const report = JSON.parse(await readFile(join(output, 'manifest.json'), 'utf8'))
        expect(report.downloadComplete).toBe(false)
        expect(report.saved).toBe(0)
        expect(await readdir(join(output, 'library'))).toEqual([])
    })
})
